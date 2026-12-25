import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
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
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar-testing';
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
import { vitestKit } from '@leyyo/test/vitest';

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

describe.skipIf(account === undefined)('Snowflake', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-snowflake',
    target: 'Snowflake',
    kind: 'account',
  });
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
  /**
   * The answer of a statement by its text, over `rows` and `updated`: the count of the rows it
   * changed, or an error it fails with.
   */
  answer?: (
    sqlText: string,
  ) => { updated?: number | undefined; error?: Error | undefined } | undefined;

  execute(options: StatementOption): void {
    this.statements.push(options);
    const answer = this.answer?.(options.sqlText);
    if (answer?.error !== undefined) {
      options.complete?.(answer.error as never, {} as never, undefined);
      return;
    }
    const updated = answer?.updated ?? this.updated;
    const statement = {
      getNumUpdatedRows: () => updated,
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

describe('Snowflake without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: ColumnarSnowflake): Internals => db as unknown as Internals;

  test('[columnar-t203] maps server codes, SQLSTATEs and the codes of the SDK', () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, abstract new (...args: never[]) => object][] = [
      [error({ code: '001003', sqlState: '42000' }), ColumnarQueryError],
      [error({ code: '002003', sqlState: '42S02' }), ColumnarQueryError],
      [error({ code: '100038', sqlState: '22018' }), ColumnarQueryError],
      [error({ code: '003001', sqlState: '42501' }), ColumnarAuthenticationError],
      [error({ code: 390100, sqlState: '08004' }), ColumnarAuthenticationError],
      [error({ code: '000630', sqlState: '57014' }), ColumnarTimeoutError],
      [error({ code: '000606', sqlState: '57P03' }), ColumnarUnavailableError],
      [error({ code: '000625', sqlState: '57014' }), ColumnarConflictError],
      [error({ code: 401001 }), ColumnarUnavailableError],
      [error({ code: 409008 }), ColumnarQueryError],
      [error({ response: { statusCode: 429 } }), ColumnarQuotaError],
      [error({ code: '999999', sqlState: 'XX000' }), ColumnarDatabaseError],
    ];
    for (const [e, cls] of cases) {
      assert.ok(db.mapError(e) instanceof cls, JSON.stringify(e));
    }
  });

  test('[columnar-t204] gives rows of a select and the count of a DML statement', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.rows = [{ id: 1 }];
    testMatch.same(await internals(db).run(native, 'SELECT id FROM t WHERE id = ?', [1]), {
      rows: [{ id: 1 }],
    });
    native.rows = [{ 'number of rows inserted': 2 }];
    native.updated = 2;
    testMatch.same(await internals(db).run(native, 'INSERT INTO t VALUES (?), (?)', [1, 2]), {
      rows: [],
      affected: 2,
    });
    testMatch.same(
      native.statements.map((i) => i.binds),
      [[1], [1, 2]],
    );
  });

  test('[columnar-t205] named parameters are refused', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    await assert.rejects(
      internals(db).run(new FakeConnection(), 'SELECT :a', { a: 1 }),
      DeveloperError,
    );
  });

  test('[columnar-t206] insert binds every row to one statement; a missing column binds NULL', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    testMatch.same(
      native.statements.map((i) => [i.sqlText, i.binds]),
      [
        [
          'INSERT INTO "EVENTS" ("ID", "KIND") VALUES (?, ?)',
          [
            [1, 'a'],
            [2, null],
          ],
        ],
      ],
    );
  });

  test('[columnar-t283] insert names a column as Snowflake stores an unquoted one; a name in double quotes keeps its case and cannot leave them', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'orders', [
      { day: 1, '"day"': 2, '"a""b"': 3, '"x") VALUES (1) --"': 4 },
    ]);
    assert.equal(
      native.statements[0]?.sqlText,
      'INSERT INTO "ORDERS" ("DAY", "day", "a""b", "x"") VALUES (1) --") VALUES (?, ?, ?, ?)',
    );
  });

  test('[columnar-t207] queryTimeoutMs is the statement timeout of every statement', async () => {
    const db = ColumnarSnowflake.create()
      .configure({ account: 'x', queryTimeoutMs: 1500 })
      .attach();
    const native = new FakeConnection();
    await internals(db).run(native, 'SELECT 1');
    testMatch.same(native.statements[0]?.parameters, { STATEMENT_TIMEOUT_IN_SECONDS: 2 });
  });

  test('[columnar-t208] the options win over .native(...); the rest of .native(...) is kept', () => {
    const db = ColumnarSnowflake.create()
      .configure({ account: 'acme', user: 'ada', password: 'secret', warehouse: 'wh' })
      .native({ timeout: 5000, application: 'leyyo', ...{ account: 'other' } })
      .attach();
    testMatch.same(internals(db)._connectionOptions(), {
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

  test('[columnar-t209] insert quotes each part of the table, uppercased as Snowflake resolves it', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'analytics.Events', [{ id: 1 }]);
    await internals(db).append(native, 'x" (id) SELECT 1 --', [{ id: 1 }]);
    testMatch.same(
      native.statements.map((i) => i.sqlText),
      [
        'INSERT INTO "ANALYTICS"."EVENTS" ("ID") VALUES (?)',
        'INSERT INTO "X"" (ID) SELECT 1 --" ("ID") VALUES (?)',
      ],
    );
  });

  test('[columnar-t210] keeps the session alive, and renews a lost one for the next call', () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    testMatch.like(internals(db)._connectionOptions(), { clientSessionKeepAlive: true });
    const off = ColumnarSnowflake.create('off')
      .configure({ account: 'x' })
      .native({ clientSessionKeepAlive: false })
      .attach();
    testMatch.like(internals(off)._connectionOptions(), { clientSessionKeepAlive: false });
    const lost = internals(db).isSessionLost;
    for (const code of ['390111', '390112', '390114', 390104, 407002]) {
      assert.equal(lost(Object.assign(new Error('gone'), { code })), true, String(code));
    }
    assert.equal(lost(Object.assign(new Error('denied'), { code: '390100' })), false);
    assert.equal(lost('390111'), false);
  });

  test('[columnar-t211] a statement the SDK completes with a null error gives its rows; open connects and checks', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.rows = [{ ONE: 1 }];
    native.columns = [{ name: 'ONE', type: 'fixed', precision: 1, scale: 0 }];
    const create = vi
      .spyOn(snowflake, 'createConnection')
      .mockReturnValue(native as unknown as Connection);
    try {
      const opened = await internals(db).open();
      assert.equal(opened, native);
      testMatch.same(
        native.statements.map((i) => i.sqlText),
        ['SELECT 1'],
      );
      testMatch.same(await internals(db).run(native, 'SELECT 1 AS one'), { rows: [{ ONE: 1 }] });
      await internals(db).shut(native);
      assert.equal(native.isDestroyed, true);
      const refused = new FakeConnection();
      refused.connectError = Object.assign(new Error('Incorrect username or password'), {
        code: 390100,
      });
      create.mockReturnValue(refused as unknown as Connection);
      await assert.rejects(internals(db).open(), (e: unknown) => {
        assert.equal(e, refused.connectError);
        return true;
      });
      testMatch.same(refused.statements, []);
    } finally {
      create.mockRestore();
    }
  });

  test('[columnar-t212] integers wider than a number holds come as strings, without losing a digit', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    testMatch.like(internals(db)._connectionOptions(), { jsTreatIntegerAsBigInt: true });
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
    testMatch.same(await internals(db).run(native, 'SELECT * FROM t'), {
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

  test('[columnar-t213] rows of rowMode array (.native) give their integers the same way, by position', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    native.columns = [
      { name: 'ID', type: 'fixed', precision: 38, scale: 0 },
      { name: 'SMALL', type: 'fixed', precision: 9, scale: 0 },
      { name: 'NAME', type: 'text' },
    ];
    native.rows = [[12345678901234567891n, 42n, 'a']];
    testMatch.same(await internals(db).run(native, 'SELECT * FROM t'), {
      rows: [['12345678901234567891', 42, 'a']],
    });
  });

  test('[columnar-t214] a result the driver cannot read fails the statement; the callback of the SDK never throws', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const unreadable = new ColumnarQueryError({ database: 'main', op: 'columns' });
    // The SDK completes a statement later, from its own code.
    const native = {
      execute: (options: StatementOption): void => {
        setImmediate(() => {
          const statement = {
            getNumUpdatedRows: () => -1,
            getColumns: () => {
              throw unreadable;
            },
          };
          options.complete?.(null as never, statement as never, []);
        });
      },
    };
    await assert.rejects(internals(db).run(native, 'SELECT 1'), (e: unknown) => {
      assert.equal(e, unreadable);
      return true;
    });
  });
  test('[columnar-t215] records: creates the table once, takes a missing record with MERGE, changes and removes it by the value read', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    // Taken once, then refused (the row is there); changed and removed by the value read.
    const counts = [1, 0, 1, 0, 1];
    native.answer = (sql) =>
      /^(MERGE|UPDATE|DELETE)/.test(sql) ? { updated: counts.shift() } : undefined;
    const create = vi
      .spyOn(snowflake, 'createConnection')
      .mockReturnValue(native as unknown as Connection);
    try {
      await db.connect();
      assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-a'), true);
      assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-b'), false);
      assert.equal(await db.setRecordIf('lease:migrate', 'pod-a', 'pod-b'), true);
      assert.equal(await db.setRecordIf('lease:migrate', 'pod-a', 'pod-c'), false);
      assert.equal(await db.setRecordIf('lease:migrate', 'pod-b', undefined), true);
      native.rows = [{ value: 'pod-b' }];
      assert.equal(await db.getRecord('lease:migrate'), 'pod-b');
      const merge =
        'MERGE INTO leyyo_columnar_records t USING (SELECT ? AS key, ? AS value) s ON t.key = s.key WHEN NOT MATCHED THEN INSERT (key, value) VALUES (s.key, s.value)';
      testMatch.same(
        native.statements.map((i) => [i.sqlText, i.binds]),
        [
          ['SELECT 1', undefined],
          [
            'CREATE TABLE IF NOT EXISTS leyyo_columnar_records (key VARCHAR NOT NULL PRIMARY KEY, value VARCHAR NOT NULL)',
            undefined,
          ],
          [merge, ['lease:migrate', 'pod-a']],
          [merge, ['lease:migrate', 'pod-b']],
          [
            'UPDATE leyyo_columnar_records SET value = ? WHERE key = ? AND value = ?',
            ['pod-b', 'lease:migrate', 'pod-a'],
          ],
          [
            'UPDATE leyyo_columnar_records SET value = ? WHERE key = ? AND value = ?',
            ['pod-c', 'lease:migrate', 'pod-a'],
          ],
          [
            'DELETE FROM leyyo_columnar_records WHERE key = ? AND value = ?',
            ['lease:migrate', 'pod-b'],
          ],
          ['SELECT value AS "value" FROM leyyo_columnar_records WHERE key = ?', ['lease:migrate']],
        ],
      );
    } finally {
      create.mockRestore();
    }
  });

  test('[columnar-t216] records: a statement that gave up waiting for the lock of the table is not written; other errors reach the caller', async () => {
    const db = ColumnarSnowflake.create().configure({ account: 'x' }).attach();
    const native = new FakeConnection();
    let failure: Error | undefined;
    native.answer = (sql) => (sql.startsWith('MERGE') ? { error: failure } : undefined);
    const create = vi
      .spyOn(snowflake, 'createConnection')
      .mockReturnValue(native as unknown as Connection);
    try {
      await db.connect();
      failure = Object.assign(new Error('the number of waiters for this lock exceeds'), {
        code: '000625',
        sqlState: '57014',
      });
      assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-a'), false);
      failure = Object.assign(new Error('Insufficient privileges'), {
        code: '003001',
        sqlState: '42501',
      });
      await assert.rejects(
        db.setRecordIf('lease:migrate', undefined, 'pod-a'),
        ColumnarAuthenticationError,
      );
    } finally {
      create.mockRestore();
    }
  });
});

describe('config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[columnar-t217] the main connection reads COLUMNAR_SNOWFLAKE_*, another name its own keys', () => {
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
    testMatch.like(main.$leyyo.options(), {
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
    testMatch.like(reports.$leyyo.options(), { account: 'other', user: undefined });
  });

  test('[columnar-t218] the account is required: connect fails with the config error', async () => {
    vi.stubEnv('COLUMNAR_SNOWFLAKE_ACCOUNT', undefined);
    const db = ColumnarSnowflake.create().configure(COLUMNAR_SNOWFLAKE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await assert.rejects(db.connect(), ConfigLoadError);
  });
});

describe('sealed fields', () => {
  test('[columnar-t219] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarSnowflakeConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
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
