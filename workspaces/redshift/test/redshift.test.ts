import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, ConfigLoadError, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  COLUMNAR_REDSHIFT_CONFIG,
  ColumnarRedshift,
  ColumnarRedshiftConfig,
  type ColumnarRedshiftOptions,
  redshiftData,
  type RedshiftPool,
  type RedshiftPoolConfig,
} from '@leyyo/columnar-redshift';

// The cluster suite runs when COLUMNAR_REDSHIFT_HOST is set, with _PORT, _DATABASE, _USER,
// _PASSWORD and _SSL (locally the PostgreSQL container my-postgres). The Data API suite runs when
// COLUMNAR_REDSHIFT_WORKGROUP_NAME or _CLUSTER_IDENTIFIER is set, with _DATABASE, _SECRET_ARN or
// _DB_USER, _REGION and the AWS credentials of the environment; the mode follows from the keys.
// Skipped otherwise.
const env = testTool.envOf('COLUMNAR_REDSHIFT');
const host = env['host'];
const port = env['port'];
const ssl = env['ssl'];
const cluster: ColumnarRedshiftOptions = {
  mode: 'cluster',
  host,
  ...(port === undefined ? {} : { port: Number(port) }),
  database: env['database'] ?? 'dev',
  user: env['user'],
  password: env['password'],
  ...(ssl === undefined ? {} : { ssl: ssl === 'true' }),
};
const hasData = env['workgroupName'] !== undefined || env['clusterIdentifier'] !== undefined;
const data: ColumnarRedshiftOptions = {
  mode: 'data-api',
  database: env['database'] ?? 'dev',
  workgroupName: env['workgroupName'],
  clusterIdentifier: env['clusterIdentifier'],
  secretArn: env['secretArn'],
  dbUser: env['dbUser'],
  region: env['region'],
};

const TABLE = {
  create: (t: string) => `CREATE TABLE ${t} (id INTEGER, name VARCHAR(64))`,
  drop: (t: string) => `DROP TABLE ${t}`,
  selectAll: (t: string) => `SELECT id, name FROM ${t} ORDER BY id`,
};

describe.skipIf(host === undefined)('[2] Redshift cluster', () => {
  columnarSuite(2, {
    attach: (name) => ColumnarRedshift.create(name).configure(cluster).attach(),
    dialect: {
      ...TABLE,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ($1, $2)`,
      params: (id, name) => [id, name],
      countsAffected: true,
    },
  });
});

describe.skipIf(!hasData)('[3] Redshift Data API', () => {
  columnarSuite(3, {
    attach: (name) => ColumnarRedshift.create(name).configure(data).attach(),
    dialect: {
      ...TABLE,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      params: (id, name) => ({ id, name }),
      countsAffected: true,
    },
  });
});

const {
  CancelStatementCommand,
  DescribeStatementCommand,
  ExecuteStatementCommand,
  GetStatementResultCommand,
  RedshiftDataClient,
} = redshiftData;

/** What the fake Data API answers, by statement. */
interface FakeStatement {
  readonly statuses: string[];
  readonly error?: string;
  readonly resultRows?: number;
  readonly pages?: { names: string[]; records: Record<string, unknown>[][] }[];
}

/**
 * Replaces the Data API with a fake: `respond` gives the answers of each statement in order.
 * Gives the inputs of every command sent.
 */
function fakeDataApi(statements: FakeStatement[]): { sent: { name: string; input: unknown }[] } {
  const sent: { name: string; input: unknown }[] = [];
  let current: FakeStatement | undefined;
  let polls = 0;
  vi.spyOn(RedshiftDataClient.prototype, 'send').mockImplementation(((command: {
    constructor: { name: string };
    input: unknown;
  }) => {
    sent.push({ name: command.constructor.name, input: command.input });
    if (command instanceof ExecuteStatementCommand) {
      current = statements.shift();
      polls = 0;
      return Promise.resolve({ Id: `id-${String(sent.length)}` });
    }
    if (command instanceof DescribeStatementCommand) {
      const statuses = current?.statuses ?? ['FINISHED'];
      const status = statuses[Math.min(polls, statuses.length - 1)];
      polls += 1;
      return Promise.resolve({
        Status: status,
        HasResultSet: current?.pages !== undefined,
        ...(current?.error === undefined ? {} : { Error: current.error }),
        ...(current?.resultRows === undefined ? {} : { ResultRows: current.resultRows }),
      });
    }
    if (command instanceof GetStatementResultCommand) {
      const token = (command.input as { NextToken?: string }).NextToken;
      const index = token === undefined ? 0 : Number(token);
      const page = current?.pages?.[index];
      const next = index + 1 < (current?.pages?.length ?? 0) ? String(index + 1) : undefined;
      return Promise.resolve({
        ColumnMetadata: page?.names.map((name) => ({ name })),
        Records: page?.records,
        ...(next === undefined ? {} : { NextToken: next }),
      });
    }
    return Promise.resolve({});
  }) as never);
  return { sent };
}

const DATA: ColumnarRedshiftOptions = {
  mode: 'data-api',
  database: 'dev',
  workgroupName: 'wg',
  pollIntervalMs: 1,
};

describe('[4.1] Redshift Data API without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[4.1.1] runs a statement, waits for it and reads every page', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [{ names: ['x'], records: [[{ longValue: 1 }]] }] },
      {
        statuses: ['SUBMITTED', 'STARTED', 'FINISHED'],
        pages: [
          { names: ['id', 'name'], records: [[{ longValue: 1 }, { stringValue: 'a' }]] },
          { names: ['id', 'name'], records: [[{ longValue: 2 }, { isNull: true }]] },
        ],
      },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    const result = await db.execute('SELECT id, name FROM t WHERE kind = :kind', { kind: 'k' });
    expect(result).toEqual({
      rows: [
        { id: 1, name: 'a' },
        { id: 2, name: null },
      ],
    });
    const execute = sent.filter((i) => i.name === 'ExecuteStatementCommand').at(-1);
    expect(execute?.input).toEqual({
      Sql: 'SELECT id, name FROM t WHERE kind = :kind',
      Database: 'dev',
      WorkgroupName: 'wg',
      Parameters: [{ name: 'kind', value: 'k' }],
    });
    expect(db.mode).toBe('data-api');
  });

  it('[4.1.2] a DML statement tells its count', async () => {
    fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 3 },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    expect(await db.execute('DELETE FROM t')).toEqual({ rows: [], affected: 3 });
  });

  it('[4.1.3] a failed statement is mapped by its message, the failure as its cause', async () => {
    fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FAILED'], error: 'ERROR: relation "nope" does not exist' },
      { statuses: ['FAILED'], error: 'ERROR: permission denied for relation t' },
      { statuses: ['ABORTED'], error: 'Query was cancelled' },
      { statuses: ['FAILED'], error: 'ERROR: something new' },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await expect(db.execute('SELECT * FROM nope')).rejects.toThrow(ColumnarQueryError);
    await expect(db.execute('SELECT * FROM t')).rejects.toThrow(ColumnarAuthenticationError);
    await expect(db.execute('SELECT 1')).rejects.toThrow(ColumnarTimeoutError);
    const error = await testTool.rejectionOf(db.insert('t', [{ id: 1 }]));
    expect(error).toBeInstanceOf(ColumnarDatabaseError);
    expect((error as ColumnarDatabaseError).params).toMatchObject({ op: 'insert' });
  });

  it('[4.1.4] a statement longer than queryTimeoutMs is cancelled', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['STARTED'] },
    ]);
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, queryTimeoutMs: 20 })
      .attach();
    await db.connect();
    await expect(db.execute('SELECT slow()')).rejects.toThrow(ColumnarTimeoutError);
    expect(sent.some((i) => i.name === CancelStatementCommand.name)).toBe(true);
  });

  it('[4.1.5] insert writes multi-row statements: DEFAULT for a missing column, NULL for null', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 2 },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await db.insert('events', [
      { id: 1, kind: 'a', at: new Date('2026-11-07T00:00:00Z') },
      { id: 2, at: null },
    ]);
    expect(sent.at(-2)?.input).toMatchObject({
      Sql: 'INSERT INTO "events" ("id", "kind", "at") VALUES (:p0, :p1, :p2), (:p3, DEFAULT, NULL)',
      Parameters: [
        { name: 'p0', value: '1' },
        { name: 'p1', value: 'a' },
        { name: 'p2', value: '2026-11-07T00:00:00.000Z' },
        { name: 'p3', value: '2' },
      ],
    });
  });

  it('[4.1.6] parameters are named and never null', async () => {
    fakeDataApi([{ statuses: ['FINISHED'], pages: [] }]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await expect(db.execute('SELECT $1', [1])).rejects.toThrow(DeveloperError);
    await expect(db.execute('SELECT :a', { a: null })).rejects.toThrow(DeveloperError);
  });

  it('[4.1.7] the Data API needs exactly one of a workgroup and a cluster, checked at connect', async () => {
    const none = ColumnarRedshift.create('none')
      .configure({ mode: 'data-api', database: 'dev' })
      .attach();
    await expect(none.connect()).rejects.toThrow(DeveloperError);
    const both = ColumnarRedshift.create('both')
      .configure({ mode: 'data-api', database: 'dev', workgroupName: 'wg', clusterIdentifier: 'c' })
      .attach();
    await expect(both.connect()).rejects.toThrow(DeveloperError);
  });

  it('[4.1.8] insert quotes each part of the table, lowercased as Redshift folds it', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 1 },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await db.insert('Analytics.Events', [{ id: 1 }]);
    expect(sent.at(-2)?.input).toMatchObject({
      Sql: 'INSERT INTO "analytics"."events" ("id") VALUES (:p0)',
    });
    const count = sent.length;
    const error = await testTool.rejectionOf(db.insert('events (id) SELECT 1; --', [{ id: 1 }]));
    expect((error as DeveloperError).code).toBe('leyyo.columnar.invalid-table');
    expect(sent).toHaveLength(count);
  });

  it('[4.1.9] without queryTimeoutMs the Data API still stops polling at a deadline', async () => {
    vi.useFakeTimers();
    try {
      const { sent } = fakeDataApi([{ statuses: ['STARTED'] }]);
      const db = ColumnarRedshift.create().configure(DATA).attach();
      const error = testTool.rejectionOf(db.connect());
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await error).toBeInstanceOf(ColumnarTimeoutError);
      expect(sent.some((i) => i.name === CancelStatementCommand.name)).toBe(true);
      expect(db.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('[4.1.10] int8 columns come as strings without losing a digit; narrower ones stay numbers', async () => {
    // The AWS client itself, over a request handler that answers with the JSON text of the Data
    // API, so the client's own parsing runs.
    const answers: Record<string, string> = {
      ExecuteStatement: '{"Id":"s1"}',
      DescribeStatement: '{"Id":"s1","Status":"FINISHED","HasResultSet":true}',
      GetStatementResult:
        '{"ColumnMetadata":[{"name":"id","typeName":"int8"},{"name":"n","typeName":"int4"},' +
        '{"name":"total","typeName":"int8"},{"name":"name","typeName":"varchar"}],' +
        '"Records":[[{"longValue":12345678901234567891},{"longValue":7},{"longValue":-9007199254740993},{"stringValue":"a"}],' +
        '[{"longValue":3},{"isNull":true},{"longValue":0},{"stringValue":"123"}]],"TotalNumRows":2}',
    };
    const requestHandler = {
      handle: (request: { headers: Record<string, string> }) => {
        const target = (request.headers['x-amz-target'] ?? '').split('.')[1] ?? '';
        return Promise.resolve({
          response: {
            statusCode: 200,
            headers: { 'content-type': 'application/x-amz-json-1.1' },
            body: new TextEncoder().encode(answers[target] ?? '{}'),
          },
        });
      },
    };
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, region: 'eu-west-1' })
      .native({
        dataApi: {
          requestHandler: requestHandler as never,
          credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
        },
      })
      .attach();
    await db.connect();
    expect(await db.execute('SELECT id, n, total, name FROM t')).toEqual({
      rows: [
        { id: '12345678901234567891', n: 7, total: '-9007199254740993', name: 'a' },
        { id: '3', n: null, total: '0', name: '123' },
      ],
    });
    await db.close();
  });
});

describe('[4.2] Redshift errors', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[4.2.1] maps SQLSTATE codes, AWS exceptions and sockets', () => {
    const db = ColumnarRedshift.create().configure({ host: 'localhost', database: 'dev' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
      [error({ code: '42601' }), ColumnarQueryError],
      [error({ code: '42P01' }), ColumnarQueryError],
      [error({ code: '22P02' }), ColumnarQueryError],
      [error({ code: '42501' }), ColumnarAuthenticationError],
      [error({ code: '28000' }), ColumnarAuthenticationError],
      [error({ code: '53300' }), ColumnarQuotaError],
      [error({ code: '57014' }), ColumnarTimeoutError],
      [error({ name: 'QueryTimeoutException' }), ColumnarTimeoutError],
      [error({ code: 'ECONNREFUSED' }), ColumnarUnavailableError],
      [error({ name: 'ActiveStatementsExceededException' }), ColumnarQuotaError],
      [error({ name: 'AccessDeniedException' }), ColumnarAuthenticationError],
      [error({ name: 'ValidationException' }), ColumnarQueryError],
      [error({ code: 'XX000' }), ColumnarDatabaseError],
    ];
    for (const [e, cls] of cases) {
      expect(db.mapError(e), JSON.stringify(e)).toBeInstanceOf(cls);
    }
  });

  it('[4.2.2] a cluster that cannot be reached stops connect; cluster is the default mode', async () => {
    const db = ColumnarRedshift.create()
      .configure({ host: '127.0.0.1', port: 1, database: 'dev' })
      .native({ pool: { connectionTimeoutMillis: 1000 } })
      .attach();
    expect(db.mode).toBe('cluster');
    await expect(db.connect()).rejects.toThrow(ColumnarUnavailableError);
  });
});

/** The private members of a connection the tests call. */
interface Internals {
  _poolConfig(): RedshiftPoolConfig;
  _dataConfig(): redshiftData.RedshiftDataClientConfig;
}

describe('[4.3] Redshift native options', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: ColumnarRedshift): Internals => db as unknown as Internals;

  it('[4.3.1] the pool takes .native({ pool }) under the options; port 5439 when missing', () => {
    const ca = { ca: 'pem' };
    const db = ColumnarRedshift.create()
      .configure({
        host: 'rs',
        database: 'dev',
        user: 'ada',
        password: 'secret',
        ssl: true,
        queryTimeoutMs: 2000,
      })
      .native({ pool: { max: 4, ssl: ca, ...{ host: 'other' } } })
      .attach();
    expect(internals(db)._poolConfig()).toEqual({
      max: 4,
      host: 'rs',
      port: 5439,
      database: 'dev',
      user: 'ada',
      password: 'secret',
      ssl: ca,
      statement_timeout: 2000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
  });

  it('[4.3.2] the AWS client takes .native({ dataApi }) under the region and the endpoint', () => {
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, region: 'eu-west-1', endpoint: 'http://localhost:4566' })
      .native({ dataApi: { maxAttempts: 2 } })
      .attach();
    expect(internals(db)._dataConfig()).toEqual({
      maxAttempts: 2,
      region: 'eu-west-1',
      endpoint: 'http://localhost:4566',
    });
  });

  it('[4.3.3] the pool never waits forever: connect 10 s, statements 5 min, TCP keepalive on; 0 turns a limit off', () => {
    const plain = { host: 'rs', database: 'dev', user: 'ada', password: 'secret' };
    const defaults = ColumnarRedshift.create('defaults').configure(plain).attach();
    expect(internals(defaults)._poolConfig()).toMatchObject({
      connectionTimeoutMillis: 10_000,
      statement_timeout: 300_000,
      keepAlive: true,
    });
    const native = ColumnarRedshift.create('native')
      .configure(plain)
      .native({
        pool: { connectionTimeoutMillis: 3000, statement_timeout: 4000, keepAlive: false },
      })
      .attach();
    expect(internals(native)._poolConfig()).toMatchObject({
      connectionTimeoutMillis: 3000,
      statement_timeout: 4000,
      keepAlive: false,
    });
    const off = ColumnarRedshift.create('off')
      .configure({ ...plain, connectTimeoutMs: 0, queryTimeoutMs: 0 })
      .native({ pool: { connectionTimeoutMillis: 3000 } })
      .attach();
    expect(internals(off)._poolConfig()).toMatchObject({
      connectionTimeoutMillis: 0,
      statement_timeout: 0,
    });
  });
});

describe('[4.4] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  /** Unsets the AWS keys the config takes as aliases, so the machine's own don't leak in. */
  const clearAws = (): void => {
    for (const key of ['AWS_REGION', 'AWS_ENDPOINT_URL_REDSHIFT_DATA', 'AWS_ENDPOINT_URL']) {
      vi.stubEnv(key, undefined);
    }
  };

  it('[4.4.1] the main connection reads COLUMNAR_REDSHIFT_*, another name its own keys', () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_HOST', 'rs.example.com');
    vi.stubEnv('COLUMNAR_REDSHIFT_PORT', '5440');
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('COLUMNAR_REDSHIFT_USER', 'ada');
    vi.stubEnv('COLUMNAR_REDSHIFT_PASSWORD', 'secret');
    vi.stubEnv('COLUMNAR_REDSHIFT_SSL', 'true');
    vi.stubEnv('COLUMNAR_REDSHIFT_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_REDSHIFT_LAKE_MODE', 'data-api');
    vi.stubEnv('COLUMNAR_REDSHIFT_LAKE_DATABASE', 'lake');
    vi.stubEnv('COLUMNAR_REDSHIFT_LAKE_WORKGROUP_NAME', 'wg');
    vi.stubEnv('COLUMNAR_REDSHIFT_LAKE_SECRET_ARN', 'arn:secret');
    vi.stubEnv('COLUMNAR_REDSHIFT_LAKE_POLL_INTERVAL_MS', '50');
    const main = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    const lake = ColumnarRedshift.create('lake').configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      host: 'rs.example.com',
      port: 5440,
      database: 'dev',
      user: 'ada',
      password: 'secret',
      ssl: true,
      queryTimeoutMs: 5000,
    });
    expect(main.mode).toBe('cluster');
    expect(lake.$leyyo.options()).toMatchObject({
      mode: 'data-api',
      database: 'lake',
      workgroupName: 'wg',
      secretArn: 'arn:secret',
      pollIntervalMs: 50,
      host: undefined,
    });
    expect(lake.mode).toBe('data-api');
  });

  it('[4.4.2] the region and the endpoint fall back to the keys of the AWS SDK', () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://localhost:4566');
    const db = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(db.$leyyo.options()).toMatchObject({
      region: 'eu-central-1',
      endpoint: 'http://localhost:4566',
    });
  });

  it('[4.4.3] an unknown mode and a missing database fail at connect with the config error', async () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('COLUMNAR_REDSHIFT_MODE', 'serverless');
    vi.stubEnv('COLUMNAR_REDSHIFT_OTHER_HOST', 'rs');
    const wrong = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    const missing = ColumnarRedshift.create('other').configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await expect(wrong.connect()).rejects.toBeInstanceOf(ConfigLoadError);
    await expect(missing.connect()).rejects.toBeInstanceOf(ConfigLoadError);
  });

  it('[4.4.4] cluster mode without a host fails at connect, never reaching PGHOST', async () => {
    const db = ColumnarRedshift.create('no-host').configure({ database: 'dev' }).attach();
    const error = await testTool.rejectionOf(db.connect());
    expect((error as DeveloperError).code).toBe('leyyo.columnar.redshift.missing-host');
  });
  it('[4.4.5] COLUMNAR_REDSHIFT_CONNECT_TIMEOUT_MS sets the connect timeout of the pool', () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_HOST', 'rs');
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('COLUMNAR_REDSHIFT_CONNECT_TIMEOUT_MS', '2500');
    const db = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(db.$leyyo.options()).toMatchObject({ connectTimeoutMs: 2500 });
  });
});

describe('[4.5] sealed fields', () => {
  it('[4.5.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarRedshiftConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual([
      'clusterIdentifier',
      'database',
      'dbUser',
      'endpoint',
      'host',
      'mode',
      'password',
      'port',
      'region',
      'secretArn',
      'ssl',
      'user',
      'workgroupName',
    ]);
  });
});

describe.skipIf(host === undefined)('[4.6] broken connections', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[4.6.1] a client of the pool whose session is ended while checked out never stops the process', async () => {
    const db = ColumnarRedshift.create('broken').configure(cluster).attach();
    await db.connect();
    try {
      const pool = db.native as RedshiftPool;
      const client = await pool.connect();
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await db.execute('SELECT pg_terminate_backend($1)', [rows[0]?.pid ?? 0]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(client.query('SELECT 1')).rejects.toBeDefined();
      client.release(true);
      await expect(db.execute('SELECT 1')).resolves.toBeDefined();
    } finally {
      await db.close();
    }
  });
});
