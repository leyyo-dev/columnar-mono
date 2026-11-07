import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  RedshiftDatabase,
  redshiftData,
  type RedshiftDataOptions,
  type RedshiftPoolConfig,
} from '@leyyo/columnar-redshift';

// The cluster suite runs when REDSHIFT_URL is set (postgres://user:password@host:5439/database);
// the Data API suite when REDSHIFT_DATA_DATABASE and REDSHIFT_DATA_WORKGROUP or
// REDSHIFT_DATA_CLUSTER are set (with REDSHIFT_DATA_SECRET_ARN or REDSHIFT_DATA_USER, and the
// AWS credentials and region of the environment). Skipped otherwise.
const url = process.env['REDSHIFT_URL'];
const env = process.env;

/** pg's pool options from a connection URL. */
function poolOf(value: string): RedshiftPoolConfig {
  const parsed = new URL(value);
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { port: Number(parsed.port) }),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

const data: RedshiftDataOptions | undefined =
  env['REDSHIFT_DATA_DATABASE'] === undefined
    ? undefined
    : {
        database: env['REDSHIFT_DATA_DATABASE'],
        ...(env['REDSHIFT_DATA_WORKGROUP'] === undefined
          ? {}
          : { workgroupName: env['REDSHIFT_DATA_WORKGROUP'] }),
        ...(env['REDSHIFT_DATA_CLUSTER'] === undefined
          ? {}
          : { clusterIdentifier: env['REDSHIFT_DATA_CLUSTER'] }),
        ...(env['REDSHIFT_DATA_SECRET_ARN'] === undefined
          ? {}
          : { secretArn: env['REDSHIFT_DATA_SECRET_ARN'] }),
        ...(env['REDSHIFT_DATA_USER'] === undefined ? {} : { dbUser: env['REDSHIFT_DATA_USER'] }),
      };

const TABLE = {
  create: (t: string) => `CREATE TABLE ${t} (id INTEGER, name VARCHAR(64))`,
  drop: (t: string) => `DROP TABLE ${t}`,
  selectAll: (t: string) => `SELECT id, name FROM ${t} ORDER BY id`,
};

describe.skipIf(url === undefined)('[2] Redshift cluster', () => {
  columnarSuite(2, {
    attach: (name) =>
      RedshiftDatabase.create(name)
        .redshift(poolOf(url ?? ''))
        .attach(),
    dialect: {
      ...TABLE,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ($1, $2)`,
      params: (id, name) => [id, name],
      countsAffected: true,
    },
  });
});

describe.skipIf(data === undefined)('[3] Redshift Data API', () => {
  columnarSuite(3, {
    attach: (name) =>
      RedshiftDatabase.create(name)
        .dataApi(data ?? { database: '' })
        .attach(),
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

const DATA: RedshiftDataOptions = { database: 'dev', workgroupName: 'wg', pollIntervalMs: 1 };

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
    const db = RedshiftDatabase.create().dataApi(DATA).attach();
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
    const db = RedshiftDatabase.create().dataApi(DATA).attach();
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
    const db = RedshiftDatabase.create().dataApi(DATA).attach();
    await db.connect();
    await expect(db.execute('SELECT * FROM nope')).rejects.toThrow(ColumnarQueryError);
    await expect(db.execute('SELECT * FROM t')).rejects.toThrow(ColumnarAuthenticationError);
    await expect(db.execute('SELECT 1')).rejects.toThrow(ColumnarUnavailableError);
    const error = await db.insert('t', [{ id: 1 }]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ColumnarDatabaseError);
    expect((error as ColumnarDatabaseError).params).toMatchObject({ op: 'insert' });
  });

  it('[4.1.4] a statement longer than queryTimeoutMs is cancelled', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['STARTED'] },
    ]);
    const db = RedshiftDatabase.create().columnar({ queryTimeoutMs: 20 }).dataApi(DATA).attach();
    await db.connect();
    await expect(db.execute('SELECT slow()')).rejects.toThrow(ColumnarUnavailableError);
    expect(sent.some((i) => i.name === CancelStatementCommand.name)).toBe(true);
  });

  it('[4.1.5] insert writes multi-row statements: DEFAULT for a missing column, NULL for null', async () => {
    const { sent } = fakeDataApi([
      { statuses: ['FINISHED'], pages: [] },
      { statuses: ['FINISHED'], resultRows: 2 },
    ]);
    const db = RedshiftDatabase.create().dataApi(DATA).attach();
    await db.connect();
    await db.insert('events', [
      { id: 1, kind: 'a', at: new Date('2026-11-07T00:00:00Z') },
      { id: 2, at: null },
    ]);
    expect(sent.at(-2)?.input).toMatchObject({
      Sql: 'INSERT INTO events ("id", "kind", "at") VALUES (:p0, :p1, :p2), (:p3, DEFAULT, NULL)',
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
    const db = RedshiftDatabase.create().dataApi(DATA).attach();
    await db.connect();
    await expect(db.execute('SELECT $1', [1])).rejects.toThrow(DeveloperError);
    await expect(db.execute('SELECT :a', { a: null })).rejects.toThrow(DeveloperError);
  });

  it('[4.1.7] the Data API needs exactly one of a workgroup and a cluster', () => {
    expect(() => RedshiftDatabase.create().dataApi({ database: 'dev' }).attach()).toThrow(
      DeveloperError,
    );
    expect(() =>
      RedshiftDatabase.create()
        .dataApi({ database: 'dev', workgroupName: 'wg', clusterIdentifier: 'c' })
        .attach(),
    ).toThrow(DeveloperError);
  });
});

describe('[4.2] Redshift errors', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[4.2.1] maps SQLSTATE codes, AWS exceptions and sockets', () => {
    const db = RedshiftDatabase.create().redshift({ host: 'localhost' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
      [error({ code: '42601' }), ColumnarQueryError],
      [error({ code: '42P01' }), ColumnarQueryError],
      [error({ code: '22P02' }), ColumnarQueryError],
      [error({ code: '42501' }), ColumnarAuthenticationError],
      [error({ code: '28000' }), ColumnarAuthenticationError],
      [error({ code: '53300' }), ColumnarQuotaError],
      [error({ code: '57014' }), ColumnarUnavailableError],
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

  it('[4.2.2] a cluster that cannot be reached stops connect; one mode only', async () => {
    const db = RedshiftDatabase.create()
      .redshift({ host: '127.0.0.1', port: 1, connectionTimeoutMillis: 1000 })
      .attach();
    expect(db.mode).toBe('cluster');
    await expect(db.connect()).rejects.toThrow(ColumnarUnavailableError);
    expect(() => RedshiftDatabase.create().redshift({}).dataApi(DATA).attach()).toThrow(
      DeveloperError,
    );
  });
});
