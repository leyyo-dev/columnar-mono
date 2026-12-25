import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  ConfigLoadError,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  Logger,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarConflictError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar-testing';
import {
  COLUMNAR_REDSHIFT_CONFIG,
  ColumnarRedshift,
  ColumnarRedshiftConfig,
  type ColumnarRedshiftOptions,
  type RedshiftPool,
  type RedshiftPoolConfig,
} from '@leyyo/columnar-redshift';
import { redshiftData } from '@leyyo/columnar-redshift/sdk';
import { vitestKit } from '@leyyo/test/vitest';

// The cluster suite runs when COLUMNAR_REDSHIFT_HOST is set, with _PORT, _DATABASE, _USER,
// _PASSWORD and _SSL (locally the PostgreSQL container ly-postgres). The Data API suite runs when
// COLUMNAR_REDSHIFT_WORKGROUP_NAME or _CLUSTER_IDENTIFIER is set, with _DATABASE, _SECRET_ARN or
// _DB_USER, _REGION and the AWS credentials of the environment; the mode follows from the keys.
// Skipped otherwise.
const env = testTool.envOf('COLUMNAR_REDSHIFT');
const host = env['host'];
/** Whether the keys name the catalog's server, not an account. */
const IS_LOCAL = /localhost|127\.0\.0\.1/.test(host ?? '');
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

describe.skipIf(host === undefined)('Redshift cluster', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-redshift',
    target: IS_LOCAL
      ? 'PostgreSQL 16 standing in for Amazon Redshift (postgres:16-alpine)'
      : 'Amazon Redshift',
    kind: IS_LOCAL ? 'emulator' : 'account',
  });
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

describe.skipIf(!hasData)('Redshift Data API', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-redshift',
    target: 'Amazon Redshift Data API',
    kind: 'account',
  });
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
  BatchExecuteStatementCommand,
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
  /** The counts of the sub-statements of a batch. */
  readonly subRows?: number[];
  readonly pages?: { names: string[]; records: Record<string, unknown>[][] }[];
}

/**
 * Replaces the Data API with a fake: `respond` gives the answers of each statement in order.
 * Gives the inputs of every command sent.
 */
function fakeDataApi(
  statements: FakeStatement[],
  cancel?: () => Promise<unknown>,
  /** Whether the `count`-th command of its name gets no answer, until its signal aborts. */
  isSilent: (name: string, count: number) => boolean = () => false,
): { sent: { name: string; input: unknown; options?: { abortSignal?: AbortSignal } }[] } {
  const sent: { name: string; input: unknown; options?: { abortSignal?: AbortSignal } }[] = [];
  let current: FakeStatement | undefined;
  let polls = 0;
  vi.spyOn(RedshiftDataClient.prototype, 'send').mockImplementation(((
    command: {
      constructor: { name: string };
      input: unknown;
    },
    options?: { abortSignal?: AbortSignal },
  ) => {
    sent.push({
      name: command.constructor.name,
      input: command.input,
      ...(options === undefined ? {} : { options }),
    });
    const { name } = command.constructor;
    if (isSilent(name, sent.filter((i) => i.name === name).length)) {
      return new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
        });
      });
    }
    if (command instanceof CancelStatementCommand && cancel !== undefined) {
      return cancel();
    }
    if (
      command instanceof ExecuteStatementCommand ||
      command instanceof BatchExecuteStatementCommand
    ) {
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
        ...(current?.subRows === undefined
          ? {}
          : { SubStatements: current.subRows.map((rows) => ({ ResultRows: rows })) }),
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

describe('Redshift Data API without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t170] runs a statement, waits for it and reads every page', async () => {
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
    testMatch.same(result, {
      rows: [
        { id: 1, name: 'a' },
        { id: 2, name: null },
      ],
    });
    const execute = sent.filter((i) => i.name === 'ExecuteStatementCommand').at(-1);
    testMatch.like(execute?.input, {
      Sql: 'SELECT id, name FROM t WHERE kind = :kind',
      Database: 'dev',
      WorkgroupName: 'wg',
      Parameters: [{ name: 'kind', value: 'k' }],
    });
    assert.equal(db.mode, 'data-api');
  });

  test('[columnar-t171] a DML statement tells its count', async () => {
    fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 3 },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    testMatch.same(await db.execute('DELETE FROM t'), { rows: [], affected: 3 });
  });

  test('[columnar-t172] a failed statement is mapped by its message, the failure as its cause', async () => {
    fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FAILED'], error: 'ERROR: relation "nope" does not exist' },
      { statuses: ['FAILED'], error: 'ERROR: permission denied for relation t' },
      { statuses: ['ABORTED'], error: 'Query was cancelled' },
      { statuses: ['FAILED'], error: 'ERROR: something new' },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT * FROM nope'), ColumnarQueryError);
    await assert.rejects(db.execute('SELECT * FROM t'), ColumnarAuthenticationError);
    await assert.rejects(db.execute('SELECT 1'), ColumnarTimeoutError);
    const error = await testTool.rejectionOf(db.insert('t', [{ id: 1 }]));
    assert.ok(error instanceof ColumnarDatabaseError);
    testMatch.like(error.params, { op: 'insert' });
  });

  test('[columnar-t173] a statement longer than queryTimeoutMs is cancelled', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['STARTED'] },
    ]);
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, queryTimeoutMs: 20 })
      .attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
    assert.equal(
      sent.some((i) => i.name === CancelStatementCommand.name),
      true,
    );
  });

  test('[columnar-t174] insert writes multi-row statements: DEFAULT for a missing column, NULL for null', async () => {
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
    testMatch.like(sent.at(-2)?.input, {
      Sql: 'INSERT INTO "events" ("id", "kind", "at") VALUES (:p0, :p1, :p2), (:p3, DEFAULT, NULL)',
      Parameters: [
        { name: 'p0', value: '1' },
        { name: 'p1', value: 'a' },
        { name: 'p2', value: '2026-11-07T00:00:00.000Z' },
        { name: 'p3', value: '2' },
      ],
    });
  });

  test('[columnar-t175] parameters are named and never null', async () => {
    fakeDataApi([{ statuses: ['FINISHED'], pages: [] }]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT $1', [1]), DeveloperError);
    await assert.rejects(db.execute('SELECT :a', { a: null }), DeveloperError);
  });

  test('[columnar-t176] the Data API needs exactly one of a workgroup and a cluster, checked at connect', async () => {
    const none = ColumnarRedshift.create('none')
      .configure({ mode: 'data-api', database: 'dev' })
      .attach();
    await assert.rejects(none.connect(), DeveloperError);
    const both = ColumnarRedshift.create('both')
      .configure({ mode: 'data-api', database: 'dev', workgroupName: 'wg', clusterIdentifier: 'c' })
      .attach();
    await assert.rejects(both.connect(), DeveloperError);
  });

  test('[columnar-t177] insert quotes each part of the table, lowercased as Redshift folds it', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 1 },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    await db.insert('Analytics.Events', [{ id: 1 }]);
    testMatch.like(sent.at(-2)?.input, {
      Sql: 'INSERT INTO "analytics"."events" ("id") VALUES (:p0)',
    });
    const count = sent.length;
    const error = await testTool.rejectionOf(db.insert('events (id) SELECT 1; --', [{ id: 1 }]));
    assert.equal((error as DeveloperError).code, 'leyyo.columnar.invalid-table');
    assert.equal(sent.length, count);
  });

  test('[columnar-t291] an ExecuteStatement without an answer is sent again with the same ClientToken, a DescribeStatement asked again', async () => {
    vi.useFakeTimers();
    try {
      const { sent } = fakeDataApi(
        [
          { statuses: ['FINISHED'], pages: [] },
          { statuses: ['FINISHED'], resultRows: 1 },
        ],
        undefined,
        // The second of each: the first statement is the check of connect.
        (name, count) =>
          count === 2 &&
          (name === ExecuteStatementCommand.name || name === DescribeStatementCommand.name),
      );
      const db = ColumnarRedshift.create().configure(DATA).attach();
      await db.connect();
      const running = db.execute('DELETE FROM t');
      await vi.advanceTimersByTimeAsync(60_000);
      testMatch.same(await running, { rows: [], affected: 1 });
      const tokens = sent
        .filter((i) => i.name === ExecuteStatementCommand.name)
        .map((i) => (i.input as { ClientToken?: string }).ClientToken);
      assert.equal(tokens.length, 3);
      assert.equal(typeof tokens[1], 'string');
      assert.equal(tokens[2], tokens[1]);
      assert.notEqual(tokens[1], tokens[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('[columnar-t292] a Data API that never answers ends the statement at queryTimeoutMs, whichever call it holds', async () => {
    for (const silent of [ExecuteStatementCommand.name, DescribeStatementCommand.name]) {
      const { sent } = fakeDataApi(
        [{ statuses: ['FINISHED'], pages: [] }, { statuses: ['STARTED'] }],
        undefined,
        (name, count) => name === silent && count > 1,
      );
      const db = ColumnarRedshift.create()
        .configure({ ...DATA, queryTimeoutMs: 50 })
        .attach();
      await db.connect();
      await assert.rejects(db.execute('DELETE FROM t'), ColumnarTimeoutError);
      // Without an answer to ExecuteStatement there is no id to cancel.
      assert.equal(
        sent.some((i) => i.name === CancelStatementCommand.name),
        silent === DescribeStatementCommand.name,
      );
      columnars.$testReset();
      vi.restoreAllMocks();
    }
  });

  test('[columnar-t293] a page of a result without an answer is asked again, then the read fails', async () => {
    vi.useFakeTimers();
    try {
      fakeDataApi(
        [
          { statuses: ['FINISHED'], pages: [] },
          { statuses: ['FINISHED'], pages: [{ names: ['id'], records: [] }] },
        ],
        undefined,
        (name, count) => name === GetStatementResultCommand.name && count > 1,
      );
      const db = ColumnarRedshift.create().configure(DATA).attach();
      await db.connect();
      const error = testTool.rejectionOf(db.execute('SELECT id FROM t'));
      await vi.advanceTimersByTimeAsync(60_000);
      assert.ok((await error) instanceof ColumnarTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  test('[columnar-t178] without queryTimeoutMs the Data API still stops polling at a deadline', async () => {
    vi.useFakeTimers();
    try {
      const { sent } = fakeDataApi([{ statuses: ['STARTED'] }]);
      const db = ColumnarRedshift.create().configure(DATA).attach();
      const error = testTool.rejectionOf(db.connect());
      await vi.advanceTimersByTimeAsync(31_000);
      assert.ok((await error) instanceof ColumnarTimeoutError);
      assert.equal(
        sent.some((i) => i.name === CancelStatementCommand.name),
        true,
      );
      assert.equal(db.isConnected, false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('[columnar-t179] int8 columns come as strings without losing a digit; narrower ones stay numbers', async () => {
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
    testMatch.same(await db.execute('SELECT id, n, total, name FROM t'), {
      rows: [
        { id: '12345678901234567891', n: 7, total: '-9007199254740993', name: 'a' },
        { id: '3', n: null, total: '0', name: '123' },
      ],
    });
    await db.close();
  });

  test('[columnar-t180] a cancel that fails is logged as a warning and never holds or reaches the caller; a statement already ended is no failure', async () => {
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    const ended = Object.assign(
      new Error('Could not cancel a query that is already in FINISHED state'),
      {
        name: 'ValidationException',
      },
    );
    const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    const answers: (() => Promise<unknown>)[] = [
      // Never answers: the caller still gets its timeout at once.
      () => new Promise(() => undefined),
      () => Promise.reject(ended),
      () => Promise.reject(denied),
    ];
    fakeDataApi(
      [
        { statuses: ['FINISHED'], pages: [] },
        { statuses: ['STARTED'] },
        { statuses: ['STARTED'] },
        { statuses: ['STARTED'] },
      ],
      () => answers.shift()?.() ?? Promise.resolve({}),
    );
    const db = ColumnarRedshift.create('stuck')
      .configure({ ...DATA, queryTimeoutMs: 20 })
      .attach();
    await db.connect();
    for (let index = 0; index < 3; index += 1) {
      await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
    }
    await testTool.settle(10);
    testMatch.same(warn.mock.calls, [
      [
        'A timed-out statement could not be stopped on the server',
        denied,
        { database: 'stuck', driver: 'redshift', statementId: testMatch.anyOf(String) },
      ],
    ]);
    vi.restoreAllMocks();
  });

  test('[columnar-t181] cancelTimeoutMs bounds the cancel, 5 s by default; 0 sets no limit', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout');
    const signals: (AbortSignal | undefined)[] = [];
    for (const [name, cancelTimeoutMs] of [
      ['given', 1234],
      ['default', undefined],
      ['free', 0],
    ] as const) {
      const { sent } = fakeDataApi([
        { statuses: ['FINISHED'], pages: [] },
        { statuses: ['STARTED'] },
      ]);
      const db = ColumnarRedshift.create(name)
        .configure({ ...DATA, queryTimeoutMs: 20, cancelTimeoutMs })
        .attach();
      await db.connect();
      await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
      signals.push(sent.find((i) => i.name === CancelStatementCommand.name)?.options?.abortSignal);
    }
    testMatch.same(
      limits.mock.calls.map(([ms]) => ms),
      [1234, 5000],
    );
    assert.ok(signals[0] instanceof AbortSignal);
    assert.ok(signals[1] instanceof AbortSignal);
    assert.equal(signals[2], undefined);
    limits.mockRestore();
  });

  test('[columnar-t182] queryTimeoutMs 0 sets no limit of its own: the statement is awaited, never cancelled at once', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['STARTED', 'STARTED', 'STARTED', 'FINISHED'], resultRows: 2 },
    ]);
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, queryTimeoutMs: 0 })
      .attach();
    await db.connect();
    testMatch.same(await db.execute('DELETE FROM t'), { rows: [], affected: 2 });
    assert.equal(
      sent.some((i) => i.name === CancelStatementCommand.name),
      false,
    );
  });

  test('[columnar-t183] a record is created by one batch, LOCK then the insert while the key is missing; the count of the insert tells', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 0 },
      { statuses: ['STARTED', 'FINISHED'], subRows: [0, 1] },
      { statuses: ['FINISHED'], subRows: [0, 0] },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    assert.equal(await db.setRecordIf('lease:migrate', undefined, "pod-a's"), true);
    assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-b'), false);
    const create = sent.find((i) => i.name === 'ExecuteStatementCommand' && i !== sent[0]);
    assert.match(
      (create?.input as { Sql: string }).Sql,
      /^CREATE TABLE IF NOT EXISTS leyyo_columnar_records /,
    );
    const batches = sent.filter((i) => i.name === 'BatchExecuteStatementCommand');
    assert.equal(batches.length, 2);
    const batch = batches[0]?.input as {
      Sqls: string[];
      Parameters: unknown;
      WorkgroupName: string;
    };
    assert.equal(batch.Sqls.length, 2);
    assert.equal(batch.Sqls[0], 'LOCK leyyo_columnar_records');
    assert.match(
      batch.Sqls[1] ?? '',
      /^INSERT INTO leyyo_columnar_records \("key", "value"\) SELECT /,
    );
    assert.match(batch.Sqls[1] ?? '', /WHERE "key" = :key\) AS c WHERE c\.n = 0$/);
    testMatch.same(batch.Parameters, [
      { name: 'key', value: 'lease:migrate' },
      { name: 'value', value: "pod-a's" },
    ]);
    assert.equal(batch.WorkgroupName, 'wg');
  });

  test('[columnar-t184] a record is changed and removed by one statement that compares the value; read by its key', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 0 },
      { statuses: ['FINISHED'], resultRows: 1 },
      { statuses: ['FINISHED'], resultRows: 0 },
      { statuses: ['FINISHED'], pages: [{ names: ['value'], records: [[{ stringValue: 'b' }]] }] },
      {
        statuses: ['FAILED'],
        error:
          'ERROR: 1023 DETAIL: Serializable isolation violation on table - 100, transactions forming the cycle are: 1, 2',
      },
    ]);
    const db = ColumnarRedshift.create().configure(DATA).attach();
    await db.connect();
    assert.equal(await db.setRecordIf('lease:migrate', 'a', 'b'), true);
    assert.equal(await db.setRecordIf('lease:migrate', 'a', undefined), false);
    assert.equal(await db.getRecord('lease:migrate'), 'b');
    // A conflict of the database is no write.
    assert.equal(await db.setRecordIf('lease:migrate', 'b', 'c'), false);
    const statements = sent
      .filter((i) => i.name === 'ExecuteStatementCommand')
      .slice(2)
      .map((i) => i.input as { Sql: string; Parameters: unknown });
    testMatch.like(statements[0], {
      Sql: 'UPDATE leyyo_columnar_records SET "value" = :next WHERE "key" = :key AND "value" = :expected',
      Database: 'dev',
      WorkgroupName: 'wg',
      Parameters: [
        { name: 'key', value: 'lease:migrate' },
        { name: 'expected', value: 'a' },
        { name: 'next', value: 'b' },
      ],
    });
    assert.equal(
      statements[1]?.Sql,
      'DELETE FROM leyyo_columnar_records WHERE "key" = :key AND "value" = :expected',
    );
    assert.equal(
      statements[2]?.Sql,
      'SELECT "value" FROM leyyo_columnar_records WHERE "key" = :key',
    );
  });
});

describe('Redshift errors', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t185] maps SQLSTATE codes, AWS exceptions and sockets', () => {
    const db = ColumnarRedshift.create().configure({ host: 'localhost', database: 'dev' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, abstract new (...args: never[]) => object][] = [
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
      assert.ok(db.mapError(e) instanceof cls, JSON.stringify(e));
    }
  });

  test('[columnar-t186] a cluster that cannot be reached stops connect; cluster is the default mode', async () => {
    const db = ColumnarRedshift.create()
      .configure({ host: '127.0.0.1', port: 1, database: 'dev' })
      .native({ pool: { connectionTimeoutMillis: 1000 } })
      .attach();
    assert.equal(db.mode, 'cluster');
    await assert.rejects(db.connect(), ColumnarUnavailableError);
  });

  test('[columnar-t187] a serialization failure is a conflict: SQLSTATE 40001 and 40P01, Redshift error 1023 by its message', () => {
    const db = ColumnarRedshift.create().configure({ host: 'localhost', database: 'dev' }).attach();
    const error = (message: string, fields: Record<string, unknown>): Error =>
      Object.assign(new Error(message), fields);
    const cases = [
      error('could not serialize access due to concurrent update', { code: '40001' }),
      error('deadlock detected', { code: '40P01' }),
      error('1023', { code: 'XX000' }),
      error('ERROR: 1023 DETAIL: Serializable isolation violation on table - 100', {
        code: 'XX000',
      }),
    ];
    assert.ok(db.mapError(cases[0]) instanceof ColumnarConflictError);
    assert.ok(db.mapError(cases[1]) instanceof ColumnarConflictError);
    assert.ok(db.mapError(cases[3]) instanceof ColumnarConflictError);
    // A bare internal error stays one.
    assert.ok(db.mapError(cases[2]) instanceof ColumnarDatabaseError);
  });
});

/** The private members of a connection the tests call. */
interface Internals {
  _poolConfig(): RedshiftPoolConfig;
  _dataConfig(): redshiftData.RedshiftDataClientConfig;
}

describe('Redshift native options', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: ColumnarRedshift): Internals => db as unknown as Internals;

  test('[columnar-t188] the pool takes .native({ pool }) under the options; port 5439 when missing', () => {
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
    testMatch.same(internals(db)._poolConfig(), {
      max: 4,
      host: 'rs',
      port: 5439,
      database: 'dev',
      user: 'ada',
      password: 'secret',
      ssl: ca,
      statement_timeout: 2000,
      query_timeout: 12_000,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
  });

  test('[columnar-t189] the AWS client takes .native({ dataApi }) under the region and the endpoint', () => {
    const db = ColumnarRedshift.create()
      .configure({ ...DATA, region: 'eu-west-1', endpoint: 'http://localhost:4566' })
      .native({ dataApi: { maxAttempts: 2 } })
      .attach();
    testMatch.same(internals(db)._dataConfig(), {
      maxAttempts: 2,
      region: 'eu-west-1',
      endpoint: 'http://localhost:4566',
    });
  });

  test('[columnar-t190] the pool never waits forever: connect 10 s, statements 5 min, TCP keepalive on; 0 turns a limit off', () => {
    const plain = { host: 'rs', database: 'dev', user: 'ada', password: 'secret' };
    const defaults = ColumnarRedshift.create('defaults').configure(plain).attach();
    testMatch.like(internals(defaults)._poolConfig(), {
      connectionTimeoutMillis: 10_000,
      statement_timeout: 300_000,
      query_timeout: 310_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    const native = ColumnarRedshift.create('native')
      .configure(plain)
      .native({
        pool: { connectionTimeoutMillis: 3000, statement_timeout: 4000, keepAlive: false },
      })
      .attach();
    testMatch.like(internals(native)._poolConfig(), {
      connectionTimeoutMillis: 3000,
      statement_timeout: 4000,
      keepAlive: false,
    });
    const off = ColumnarRedshift.create('off')
      .configure({ ...plain, connectTimeoutMs: 0, queryTimeoutMs: 0 })
      .native({ pool: { connectionTimeoutMillis: 3000 } })
      .attach();
    testMatch.like(internals(off)._poolConfig(), {
      connectionTimeoutMillis: 0,
      statement_timeout: 0,
    });
    assert.equal(internals(off)._poolConfig().query_timeout, undefined);
  });

  test('[columnar-t191] the credentials of the options go to the AWS client over .native({ dataApi }); none without a source', async () => {
    const fromNative = { accessKeyId: 'native', secretAccessKey: 'native' };
    const db = ColumnarRedshift.create('keys')
      .configure({ ...DATA, accessKeyId: 'AKIDRS', secretAccessKey: 'secret' })
      .native({ dataApi: { credentials: fromNative } })
      .attach();
    const credentials = internals(db)._dataConfig().credentials;
    assert.equal(typeof credentials, 'function');
    testMatch.like(await (credentials as () => Promise<object>)(), { accessKeyId: 'AKIDRS' });
    const chain = ColumnarRedshift.create('chain').configure(DATA).attach();
    assert.equal(internals(chain)._dataConfig().credentials, undefined);
  });

  test('[columnar-t192] credential options that do not fit together are a developer error', () => {
    const db = ColumnarRedshift.create('misfit')
      .configure({ ...DATA, roleSessionName: 'reports' })
      .attach();
    assert.equal(
      testTool.codeOf(() => internals(db)._dataConfig()),
      'leyyo.cloud.aws.missing-role',
    );
  });
});

describe('config', () => {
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

  test('[columnar-t193] the main connection reads COLUMNAR_REDSHIFT_*, another name its own keys', () => {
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
    testMatch.like(main.$leyyo.options(), {
      host: 'rs.example.com',
      port: 5440,
      database: 'dev',
      user: 'ada',
      password: 'secret',
      ssl: true,
      queryTimeoutMs: 5000,
    });
    assert.equal(main.mode, 'cluster');
    testMatch.like(lake.$leyyo.options(), {
      mode: 'data-api',
      database: 'lake',
      workgroupName: 'wg',
      secretArn: 'arn:secret',
      pollIntervalMs: 50,
      host: undefined,
    });
    assert.equal(lake.mode, 'data-api');
  });

  test('[columnar-t194] the region and the endpoint fall back to the keys of the AWS SDK', () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://localhost:4566');
    const db = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      region: 'eu-central-1',
      endpoint: 'http://localhost:4566',
    });
  });

  test('[columnar-t195] an unknown mode and a missing database fail at connect with the config error', async () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('COLUMNAR_REDSHIFT_MODE', 'serverless');
    vi.stubEnv('COLUMNAR_REDSHIFT_OTHER_HOST', 'rs');
    const wrong = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    const missing = ColumnarRedshift.create('other').configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await assert.rejects(wrong.connect(), ConfigLoadError);
    await assert.rejects(missing.connect(), ConfigLoadError);
  });

  test('[columnar-t196] cluster mode without a host fails at connect, never reaching PGHOST', async () => {
    const db = ColumnarRedshift.create('no-host').configure({ database: 'dev' }).attach();
    const error = await testTool.rejectionOf(db.connect());
    assert.equal((error as DeveloperError).code, 'leyyo.columnar.redshift.missing-host');
  });
  test('[columnar-t197] COLUMNAR_REDSHIFT_CONNECT_TIMEOUT_MS sets the connect timeout of the pool', () => {
    clearAws();
    vi.stubEnv('COLUMNAR_REDSHIFT_HOST', 'rs');
    vi.stubEnv('COLUMNAR_REDSHIFT_DATABASE', 'dev');
    vi.stubEnv('COLUMNAR_REDSHIFT_CONNECT_TIMEOUT_MS', '2500');
    const db = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), { connectTimeoutMs: 2500 });
  });
});

describe('sealed fields', () => {
  test('[columnar-t198] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarRedshiftConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'accessKeyId',
      'clusterIdentifier',
      'database',
      'dbUser',
      'endpoint',
      'externalId',
      'host',
      'insecure',
      'mode',
      'password',
      'port',
      'profile',
      'region',
      'roleArn',
      'roleSessionName',
      'secretAccessKey',
      'secretArn',
      'sessionToken',
      'ssl',
      'user',
      'webIdentityTokenFile',
      'workgroupName',
    ]);
  });
});

describe.skipIf(host === undefined)('broken connections', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-redshift',
    target: IS_LOCAL
      ? 'PostgreSQL 16 standing in for Amazon Redshift (postgres:16-alpine)'
      : 'Amazon Redshift',
    kind: IS_LOCAL ? 'emulator' : 'account',
  });
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t199] a client of the pool whose session is ended while checked out never stops the process', async () => {
    const db = ColumnarRedshift.create('broken').configure(cluster).attach();
    await db.connect();
    try {
      const pool = db.native as RedshiftPool;
      const client = await pool.connect();
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await db.execute('SELECT pg_terminate_backend($1)', [rows[0]?.pid ?? 0]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await assert.rejects(client.query('SELECT 1'));
      client.release(true);
      assert.notEqual(await db.execute('SELECT 1'), undefined);
    } finally {
      await db.close();
    }
  });

  test('[columnar-t200] a statement over queryTimeoutMs is stopped by the server itself (statement_timeout), not only given up on', async () => {
    const db = ColumnarRedshift.create('slow')
      .configure({ ...cluster, queryTimeoutMs: 500 })
      .attach();
    await db.connect();
    const marker = `leyyo-timeout-${String(Date.now())}`;
    try {
      await assert.rejects(db.execute(`SELECT pg_sleep(5) /* ${marker} */`), ColumnarTimeoutError);
      const { rows } = await db.execute<{ total: string }>(
        `SELECT count(*) AS total FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%${marker}%' AND pid <> pg_backend_pid()`,
      );
      assert.equal(Number(rows[0]?.total), 0);
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(host === undefined)('a server that falls silent', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-redshift',
    target: IS_LOCAL
      ? 'PostgreSQL 16 standing in for Amazon Redshift (postgres:16-alpine)'
      : 'Amazon Redshift',
    kind: IS_LOCAL ? 'emulator' : 'account',
  });
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t280] costs the call its time limit and the pool its client, never a wait without end', async () => {
    const pairs: { readonly client: Socket; readonly upstream: Socket }[] = [];
    const proxy = createServer((client) => {
      const upstream = connect(Number(port ?? 5439), host);
      pairs.push({ client, upstream });
      client.on('error', () => undefined).on('close', () => upstream.destroy());
      upstream.on('error', () => undefined).on('close', () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const db = ColumnarRedshift.create('silent')
      .configure({
        ...cluster,
        host: '127.0.0.1',
        port: (proxy.address() as AddressInfo).port,
      })
      .native({ pool: { max: 1, query_timeout: 300 } })
      .attach();
    try {
      await db.connect();
      for (const { client, upstream } of pairs) {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        upstream.resume();
      }
      await assert.rejects(db.execute('SELECT 1'), ColumnarTimeoutError);
      // The only place of the pool is free again: a new connection answers.
      testMatch.same((await db.execute('SELECT 1 AS n')).rows, [{ n: 1 }]);
    } finally {
      await db.close();
      proxy.close();
      for (const { client } of pairs) {
        client.destroy();
      }
    }
  });
});

describe('settings out of range', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
  });

  test('[columnar-t201] a poll interval below 1 ms or a time above 2147483647 ms is refused in the options and at the config load', () => {
    for (const options of [{ pollIntervalMs: 0 }, { connectTimeoutMs: 2_147_483_648 }]) {
      assert.throws(
        () =>
          ColumnarRedshift.create('bad')
            .configure({ ...DATA, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.columnar.invalid-options' }),
        JSON.stringify(options),
      );
      columnars.$testReset();
    }
    config.load({
      sources: [
        testTool.source(
          {
            COLUMNAR_REDSHIFT_MODE: 'data-api',
            COLUMNAR_REDSHIFT_DATABASE: 'dev',
            COLUMNAR_REDSHIFT_POLL_INTERVAL_MS: '0',
          },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(ColumnarRedshiftConfig));
  });
});
