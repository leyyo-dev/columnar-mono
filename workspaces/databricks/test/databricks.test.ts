import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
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
  COLUMNAR_DATABRICKS_CONFIG,
  ColumnarDatabricks,
  ColumnarDatabricksConfig,
  type ColumnarDatabricksOptions,
  type DatabricksConnectionOptions,
} from '@leyyo/columnar-databricks';

// Runs against a SQL warehouse when COLUMNAR_DATABRICKS_HOST is set, with _PATH (the HTTP path of
// the warehouse), _TOKEN, _CATALOG and _SCHEMA; skipped otherwise.
const env = testTool.envOf('COLUMNAR_DATABRICKS');
const host = env['host'];
const options: ColumnarDatabricksOptions = {
  host: host ?? '',
  path: env['path'] ?? '',
  token: env['token'],
  catalog: env['catalog'],
  schema: env['schema'],
};

describe.skipIf(host === undefined)('[2] Databricks', () => {
  columnarSuite(2, {
    attach: (name) => ColumnarDatabricks.create(name).configure(options).attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT, name STRING)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      params: (id, name) => ({ id, name }),
      countsAffected: true,
    },
  });
});

/** A session of @databricks/sql that runs nothing: it records the statements. */
class FakeSession {
  readonly statements: { sql: string; options: unknown }[] = [];
  readonly answers: Record<string, unknown>[][] = [];

  executeStatement(sql: string, options: unknown): Promise<unknown> {
    this.statements.push({ sql, options });
    const rows = this.answers.shift() ?? [];
    return Promise.resolve({
      fetchAll: () => Promise.resolve(rows),
      close: () => Promise.resolve(),
    });
  }
}

/** The protected members of a connection the tests call with a fake session. */
interface Internals {
  _connectionOptions(): DatabricksConnectionOptions;
  run(native: unknown, sql: string, params?: ColumnarParams): Promise<ColumnarResult>;
  append(native: unknown, table: string, rows: readonly ColumnarRow[]): Promise<void>;
  isSessionLost: (e: unknown) => boolean;
}

const OPTIONS: ColumnarDatabricksOptions = { host: 'x', path: '/p', token: 't' };

describe('[3.1] Databricks without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: ColumnarDatabricks): Internals => db as unknown as Internals;

  test('[3.1.1] maps SQLSTATEs, operation states, HTTP statuses and the errors of the driver', () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, abstract new (...args: never[]) => object][] = [
      [error({ sqlState: '42P01' }), ColumnarQueryError],
      [error({ sqlState: '42601' }), ColumnarQueryError],
      [error({ sqlState: '42501' }), ColumnarAuthenticationError],
      [error({ errorCode: 'ERROR', response: { sqlState: '22012' } }), ColumnarQueryError],
      [error({ errorCode: 'TIMEOUT' }), ColumnarTimeoutError],
      [error({ name: 'AuthenticationError' }), ColumnarAuthenticationError],
      [error({ name: 'RetryError' }), ColumnarUnavailableError],
      [error({ statusCode: 403 }), ColumnarAuthenticationError],
      [error({ statusCode: 429 }), ColumnarQuotaError],
      [error({ statusCode: 503 }), ColumnarUnavailableError],
      [error({ code: 'ECONNREFUSED' }), ColumnarUnavailableError],
      [error({ sqlState: 'XX000' }), ColumnarDatabaseError],
    ];
    for (const [e, cls] of cases) {
      assert.ok(db.mapError(e) instanceof cls, JSON.stringify(e));
    }
  });

  test('[3.1.2] passes named and positional parameters; a DML answer becomes `affected`', async () => {
    const db = ColumnarDatabricks.create()
      .configure({ ...OPTIONS, queryTimeoutMs: 1500 })
      .attach();
    const native = new FakeSession();
    native.answers.push([{ id: 1 }], [{ num_affected_rows: 2, num_inserted_rows: 2 }]);
    testMatch.same(await internals(db).run(native, 'SELECT id FROM t WHERE id = :id', { id: 1 }), {
      rows: [{ id: 1 }],
    });
    testMatch.same(await internals(db).run(native, 'DELETE FROM t WHERE id > ?', [0]), {
      rows: [],
      affected: 2,
    });
    testMatch.same(
      native.statements.map((i) => i.options),
      [
        { namedParameters: { id: 1 }, queryTimeout: 2 },
        { ordinalParameters: [0], queryTimeout: 2 },
      ],
    );
  });

  test('[3.1.3] insert writes multi-row statements with DEFAULT for a missing column', async () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const native = new FakeSession();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    testMatch.same(native.statements, [
      {
        sql: 'INSERT INTO `events` (`id`, `kind`) VALUES (:p0, :p1), (:p2, DEFAULT)',
        // The default limit of a statement (dsr.10.3): 5 minutes.
        options: { namedParameters: { p0: 1, p1: 'a', p2: 2 }, queryTimeout: 300 },
      },
    ]);
  });

  test('[3.1.4] the options win over .native(...); a token logs in with it', () => {
    const db = ColumnarDatabricks.create()
      .configure(OPTIONS)
      .native({ socketTimeout: 5000, authType: 'databricks-oauth', ...{ host: 'other' } })
      .attach();
    testMatch.same(internals(db)._connectionOptions(), {
      preserveBigNumericPrecision: true,
      host: 'x',
      path: '/p',
      socketTimeout: 5000,
      authType: 'access-token',
      token: 't',
    });
    columnars.$testReset();
    const oauth = ColumnarDatabricks.create()
      .configure({ host: 'x', path: '/p' })
      .native({ authType: 'databricks-oauth', oauthClientId: 'id' })
      .attach();
    testMatch.same(internals(oauth)._connectionOptions(), {
      preserveBigNumericPrecision: true,
      host: 'x',
      path: '/p',
      authType: 'databricks-oauth',
      oauthClientId: 'id',
    });
  });

  test('[3.1.5] insert quotes each part of the table', async () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const native = new FakeSession();
    await internals(db).append(native, 'main.analytics.events', [{ id: 1 }]);
    await internals(db).append(native, 'x` (id) SELECT 1 --', [{ id: 1 }]);
    testMatch.same(
      native.statements.map((i) => i.sql),
      [
        'INSERT INTO `main`.`analytics`.`events` (`id`) VALUES (:p0)',
        'INSERT INTO `x`` (id) SELECT 1 --` (`id`) VALUES (:p0)',
      ],
    );
  });

  test('[3.1.6] a session that expired is told apart from other errors, so it is renewed', () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const lost = internals(db).isSessionLost;
    assert.equal(lost(new Error('The session was closed or has expired')), true);
    assert.equal(lost(new Error('Invalid SessionHandle: SessionHandle [0a1b]')), true);
    assert.equal(lost(new Error('Table not found')), false);
    assert.equal(lost(undefined), false);
  });
  test('[3.1.7] BIGINT comes as its exact text, never a number that lost digits; a DECIMAL stays a number; .native(...) may turn it off', async () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const native = {
      executeStatement: () =>
        Promise.resolve({
          // As the library gives an answer with preserveBigNumericPrecision.
          fetchAll: () =>
            Promise.resolve([
              { id: 9007199254740993n, small: 42n, price: '12.50', name: 'a', n: 1 },
            ]),
          getSchema: () =>
            Promise.resolve({
              columns: [
                { columnName: 'price', typeDesc: { types: [{ primitiveEntry: { type: 15 } }] } },
                { columnName: 'name', typeDesc: { types: [{ primitiveEntry: { type: 7 } }] } },
              ],
            }),
          close: () => Promise.resolve(),
        }),
    };
    testMatch.same(await internals(db).run(native, 'SELECT * FROM t'), {
      rows: [{ id: '9007199254740993', small: '42', price: 12.5, name: 'a', n: 1 }],
    });
    columnars.$testReset();
    const off = ColumnarDatabricks.create()
      .configure(OPTIONS)
      .native({ preserveBigNumericPrecision: false })
      .attach();
    testMatch.like(internals(off)._connectionOptions(), { preserveBigNumericPrecision: false });
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[3.2.1] the main connection reads COLUMNAR_DATABRICKS_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_DATABRICKS_HOST', 'dbc.cloud.databricks.com');
    vi.stubEnv('COLUMNAR_DATABRICKS_PATH', '/sql/1.0/warehouses/abc');
    vi.stubEnv('COLUMNAR_DATABRICKS_TOKEN', 'secret');
    vi.stubEnv('COLUMNAR_DATABRICKS_CATALOG', 'main');
    vi.stubEnv('COLUMNAR_DATABRICKS_SCHEMA', 'default');
    vi.stubEnv('COLUMNAR_DATABRICKS_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_DATABRICKS_LAKE_HOST', 'other.cloud.databricks.com');
    vi.stubEnv('COLUMNAR_DATABRICKS_LAKE_PATH', '/sql/1.0/warehouses/def');
    const main = ColumnarDatabricks.create().configure(COLUMNAR_DATABRICKS_CONFIG).attach();
    const lake = ColumnarDatabricks.create('lake').configure(COLUMNAR_DATABRICKS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      host: 'dbc.cloud.databricks.com',
      path: '/sql/1.0/warehouses/abc',
      token: 'secret',
      catalog: 'main',
      schema: 'default',
      queryTimeoutMs: 5000,
    });
    testMatch.like(lake.$leyyo.options(), {
      host: 'other.cloud.databricks.com',
      path: '/sql/1.0/warehouses/def',
      token: undefined,
    });
  });

  test('[3.2.2] the host and the path are required: connect fails with the config error', async () => {
    vi.stubEnv('COLUMNAR_DATABRICKS_HOST', 'dbc.cloud.databricks.com');
    vi.stubEnv('COLUMNAR_DATABRICKS_PATH', undefined);
    const db = ColumnarDatabricks.create().configure(COLUMNAR_DATABRICKS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await assert.rejects(db.connect(), ConfigLoadError);
  });
});

describe('[3.3] sealed fields', () => {
  test('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarDatabricksConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['catalog', 'host', 'path', 'schema', 'token']);
  });
});
