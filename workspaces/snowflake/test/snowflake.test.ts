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
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  COLUMNAR_SNOWFLAKE_CONFIG,
  ColumnarSnowflake,
  ColumnarSnowflakeConfig,
  type ColumnarSnowflakeOptions,
} from '@leyyo/columnar-snowflake';
import snowflake, {
  type Connection,
  type ConnectionOptions,
  type StatementOption,
} from 'snowflake-sdk';

// Runs against Snowflake when COLUMNAR_SNOWFLAKE_ACCOUNT is set, with _USER, _PASSWORD,
// _WAREHOUSE, _DATABASE, _SCHEMA, _ROLE and _AUTHENTICATOR as the account needs; skipped
// otherwise.
const env = testTool.envOf('COLUMNAR_SNOWFLAKE');
const account = env['account'];
const options: ColumnarSnowflakeOptions = {
  account: account ?? '',
  user: env['user'],
  password: env['password'],
  warehouse: env['warehouse'],
  database: env['database'],
  schema: env['schema'],
  role: env['role'],
  authenticator: env['authenticator'],
};

describe.skipIf(account === undefined)('[2] Snowflake', () => {
  columnarSuite(2, {
    attach: (name) => ColumnarSnowflake.create(name).configure(options).attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INTEGER, name VARCHAR)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (?, ?)`,
      selectAll: (t) => `SELECT id AS "id", name AS "name" FROM ${t} ORDER BY id`,
      params: (id, name) => [id, name],
      countsAffected: true,
    },
  });
});

/** A column of the metadata of a statement: its name, its type, its precision and scale. */
interface FakeColumn {
  readonly name: string;
  readonly type: string;
  readonly precision?: number;
  readonly scale?: number;
}

/**
 * A connection of snowflake-sdk that runs nothing: it records the statements and answers as the
 * SDK does, with `null` as the error of a statement, a connect or a destroy that succeeded.
 */
class FakeConnection {
  readonly statements: StatementOption[] = [];
  rows: unknown[] = [];
  columns: FakeColumn[] = [];
  updated = -1;
  /** The error of the next connect; `null` (success) by default. */
  connectError: Error | null = null;
  isDestroyed = false;

  execute(options: StatementOption): void {
    this.statements.push(options);
    const statement = {
      getNumUpdatedRows: () => this.updated,
      getColumns: () =>
        this.columns.map((c) => ({
          getName: () => c.name,
          getIndex: () => this.columns.indexOf(c),
          getType: () => c.type,
          getPrecision: () => c.precision ?? 0,
          getScale: () => c.scale ?? 0,
          isNumber: () => c.type === 'fixed' || c.type === 'real',
        })),
    };
    options.complete?.(null as never, statement as never, this.rows);
  }

  connect(callback: (e: Error | null, connection: FakeConnection) => void): this {
    callback(this.connectError, this);
    return this;
  }

  destroy(callback: (e: Error | null, connection: FakeConnection) => void): void {
    this.isDestroyed = true;
    callback(null, this);
  }
}

/** The protected members of a connection the tests call with a fake client. */
interface Internals {
  _connectionOptions(): ConnectionOptions;
  open(): Promise<unknown>;
  shut(native: unknown): Promise<void>;
  run(native: unknown, sql: string, params?: ColumnarParams): Promise<ColumnarResult>;
  append(native: unknown, table: string, rows: readonly ColumnarRow[]): Promise<void>;
  isSessionLost: (e: unknown) => boolean;
}

describe('[3.1] Snowflake without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: ColumnarSnowflake): Internals => db as unknown as Internals;

  it('[3.1.1] maps server codes, SQLSTATEs and the codes of the SDK', () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
      [error({ code: '001003', sqlState: '42000' }), ColumnarQueryError],
      [error({ code: '002003', sqlState: '42S02' }), ColumnarQueryError],
      [error({ code: '100038', sqlState: '22018' }), ColumnarQueryError],
      [error({ code: '003001', sqlState: '42501' }), ColumnarAuthenticationError],
      [error({ code: 390100, sqlState: '08004' }), ColumnarAuthenticationError],
      [error({ code: '000630', sqlState: '57014' }), ColumnarTimeoutError],
      [error({ code: '000606', sqlState: '57P03' }), ColumnarUnavailableError],
      [error({ code: 401001 }), ColumnarUnavailableError],
      [error({ code: 409008 }), ColumnarQueryError],
      [error({ response: { statusCode: 429 } }), ColumnarQuotaError],
      [error({ code: '999999', sqlState: 'XX000' }), ColumnarDatabaseError],
    ];
    for (const [e, cls] of cases) {
      expect(db.mapError(e), JSON.stringify(e)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] gives rows of a select and the count of a DML statement', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.rows = [{ id: 1 }];
    expect(await internals(db).run(native, 'SELECT id FROM t WHERE id = ?', [1])).toEqual({
      rows: [{ id: 1 }],
    });
    native.rows = [{ 'number of rows inserted': 2 }];
    native.updated = 2;
    expect(await internals(db).run(native, 'INSERT INTO t VALUES (?), (?)', [1, 2])).toEqual({
      rows: [],
      affected: 2,
    });
    expect(native.statements.map((i) => i.binds)).toEqual([[1], [1, 2]]);
  });

  it('[3.1.3] named parameters are refused', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    await expect(internals(db).run(new FakeConnection(), 'SELECT :a', { a: 1 })).rejects.toThrow(
      DeveloperError,
    );
  });

  it('[3.1.4] insert binds every row to one statement; a missing column binds NULL', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    expect(native.statements.map((i) => [i.sqlText, i.binds])).toEqual([
      [
        'INSERT INTO "EVENTS" ("id", "kind") VALUES (?, ?)',
        [
          [1, 'a'],
          [2, null],
        ],
      ],
    ]);
  });

  it('[3.1.5] queryTimeoutMs is the statement timeout of every statement', async () => {
    const db = ColumnarSnowflake.create()
      .configure({ account: 'x', queryTimeoutMs: 1500 })
      .attach();
    const native = new FakeConnection();
    await internals(db).run(native, 'SELECT 1');
    expect(native.statements[0]?.parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 2 });
  });

  it('[3.1.6] the options win over .native(...); the rest of .native(...) is kept', () => {
    const db = ColumnarSnowflake.create()
      .configure({ account: 'acme', user: 'ada', password: 'secret', warehouse: 'wh' })
      .native({ timeout: 5000, application: 'leyyo', ...{ account: 'other' } })
      .attach();
    expect(internals(db)._connectionOptions()).toEqual({
      clientSessionKeepAlive: true,
      jsTreatIntegerAsBigInt: true,
      account: 'acme',
      username: 'ada',
      password: 'secret',
      warehouse: 'wh',
      timeout: 5000,
      application: 'leyyo',
    });
  });

  it('[3.1.7] insert quotes each part of the table, uppercased as Snowflake resolves it', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'analytics.Events', [{ id: 1 }]);
    await internals(db).append(native, 'x" (id) SELECT 1 --', [{ id: 1 }]);
    expect(native.statements.map((i) => i.sqlText)).toEqual([
      'INSERT INTO "ANALYTICS"."EVENTS" ("id") VALUES (?)',
      'INSERT INTO "X"" (ID) SELECT 1 --" ("id") VALUES (?)',
    ]);
  });

  it('[3.1.8] keeps the session alive, and renews a lost one for the next call', () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    expect(internals(db)._connectionOptions()).toMatchObject({ clientSessionKeepAlive: true });
    const off = ColumnarSnowflake.create('off')
      .configure({ account: 'x' })
      .native({ clientSessionKeepAlive: false })
      .attach();
    expect(internals(off)._connectionOptions()).toMatchObject({ clientSessionKeepAlive: false });
    const lost = internals(db).isSessionLost;
    for (const code of ['390111', '390112', '390114', 390104, 407002]) {
      expect(lost(Object.assign(new Error('gone'), { code })), String(code)).toBe(true);
    }
    expect(lost(Object.assign(new Error('denied'), { code: '390100' }))).toBe(false);
    expect(lost('390111')).toBe(false);
  });

  it('[3.1.9] a statement the SDK completes with a null error gives its rows; open connects and checks', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.rows = [{ ONE: 1 }];
    native.columns = [{ name: 'ONE', type: 'fixed', precision: 1, scale: 0 }];
    const create = vi
      .spyOn(snowflake, 'createConnection')
      .mockReturnValue(native as unknown as Connection);
    try {
      const opened = await internals(db).open();
      expect(opened).toBe(native);
      expect(native.statements.map((i) => i.sqlText)).toEqual(['SELECT 1']);
      expect(await internals(db).run(native, 'SELECT 1 AS one')).toEqual({ rows: [{ ONE: 1 }] });
      await internals(db).shut(native);
      expect(native.isDestroyed).toBe(true);
      const refused = new FakeConnection();
      refused.connectError = Object.assign(new Error('Incorrect username or password'), {
        code: 390100,
      });
      create.mockReturnValue(refused as unknown as Connection);
      await expect(internals(db).open()).rejects.toBe(refused.connectError);
      expect(refused.statements).toEqual([]);
    } finally {
      create.mockRestore();
    }
  });

  it('[3.1.10] integers wider than a number holds come as strings, without losing a digit', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    expect(internals(db)._connectionOptions()).toMatchObject({ jsTreatIntegerAsBigInt: true });
    const native = new FakeConnection();
    native.columns = [
      { name: 'ID', type: 'fixed', precision: 38, scale: 0 },
      { name: 'TOTAL', type: 'fixed', precision: 18, scale: 0 },
      { name: 'SMALL', type: 'fixed', precision: 9, scale: 0 },
      { name: 'PRICE', type: 'fixed', precision: 10, scale: 2 },
      { name: 'RATIO', type: 'real' },
      { name: 'NAME', type: 'text' },
    ];
    // With jsTreatIntegerAsBigInt the SDK gives every integer as an object of big-integer (its
    // string is the exact value); a bigint stands in for it.
    native.rows = [
      {
        ID: 12345678901234567891n,
        TOTAL: 9007199254740993n,
        SMALL: 42n,
        PRICE: 12.5,
        RATIO: 0.25,
        NAME: '7',
      },
      { ID: null, TOTAL: 0n, SMALL: null, PRICE: null, RATIO: null, NAME: null },
    ];
    expect(await internals(db).run(native, 'SELECT * FROM t')).toEqual({
      rows: [
        {
          ID: '12345678901234567891',
          TOTAL: '9007199254740993',
          SMALL: 42,
          PRICE: 12.5,
          RATIO: 0.25,
          NAME: '7',
        },
        { ID: null, TOTAL: '0', SMALL: null, PRICE: null, RATIO: null, NAME: null },
      ],
    });
  });

  it('[3.1.11] rows of rowMode array (.native) give their integers the same way, by position', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.columns = [
      { name: 'ID', type: 'fixed', precision: 38, scale: 0 },
      { name: 'SMALL', type: 'fixed', precision: 9, scale: 0 },
      { name: 'NAME', type: 'text' },
    ];
    native.rows = [[12345678901234567891n, 42n, 'a']];
    expect(await internals(db).run(native, 'SELECT * FROM t')).toEqual({
      rows: [['12345678901234567891', 42, 'a']],
    });
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.2.1] the main connection reads COLUMNAR_SNOWFLAKE_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_SNOWFLAKE_ACCOUNT', 'acme');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_USER', 'ada');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_PASSWORD', 'secret');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_WAREHOUSE', 'wh');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_DATABASE', 'dwh');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_SCHEMA', 'public');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_ROLE', 'analyst');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_AUTHENTICATOR', 'SNOWFLAKE');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_SNOWFLAKE_REPORTS_ACCOUNT', 'other');
    const main = ColumnarSnowflake.create().configure(COLUMNAR_SNOWFLAKE_CONFIG).attach();
    const reports = ColumnarSnowflake.create('reports')
      .configure(COLUMNAR_SNOWFLAKE_CONFIG)
      .attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      account: 'acme',
      user: 'ada',
      password: 'secret',
      warehouse: 'wh',
      database: 'dwh',
      schema: 'public',
      role: 'analyst',
      authenticator: 'SNOWFLAKE',
      queryTimeoutMs: 5000,
    });
    expect(reports.$leyyo.options()).toMatchObject({ account: 'other', user: undefined });
  });

  it('[3.2.2] the account is required: connect fails with the config error', async () => {
    vi.stubEnv('COLUMNAR_SNOWFLAKE_ACCOUNT', undefined);
    const db = ColumnarSnowflake.create().configure(COLUMNAR_SNOWFLAKE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await expect(db.connect()).rejects.toBeInstanceOf(ConfigLoadError);
  });
});

describe('[3.3] sealed fields', () => {
  it('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarSnowflakeConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual([
      'account',
      'authenticator',
      'database',
      'password',
      'role',
      'schema',
      'user',
      'warehouse',
    ]);
  });
});
