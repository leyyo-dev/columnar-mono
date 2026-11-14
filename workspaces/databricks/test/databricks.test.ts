import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, ConfigLoadError, envSource, registry, Sealed } from '@leyyo/core';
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
const host = process.env['COLUMNAR_DATABRICKS_HOST'];
const env = (key: string): string | undefined => process.env[`COLUMNAR_DATABRICKS_${key}`];
const options: ColumnarDatabricksOptions = {
  host: host ?? '',
  path: env('PATH') ?? '',
  token: env('TOKEN'),
  catalog: env('CATALOG'),
  schema: env('SCHEMA'),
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

  it('[3.1.1] maps SQLSTATEs, operation states, HTTP statuses and the errors of the driver', () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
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
      expect(db.mapError(e), JSON.stringify(e)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] passes named and positional parameters; a DML answer becomes `affected`', async () => {
    const db = ColumnarDatabricks.create()
      .configure({ ...OPTIONS, queryTimeoutMs: 1500 })
      .attach();
    const native = new FakeSession();
    native.answers.push([{ id: 1 }], [{ num_affected_rows: 2, num_inserted_rows: 2 }]);
    expect(await internals(db).run(native, 'SELECT id FROM t WHERE id = :id', { id: 1 })).toEqual({
      rows: [{ id: 1 }],
    });
    expect(await internals(db).run(native, 'DELETE FROM t WHERE id > ?', [0])).toEqual({
      rows: [],
      affected: 2,
    });
    expect(native.statements.map((i) => i.options)).toEqual([
      { namedParameters: { id: 1 }, queryTimeout: 2 },
      { ordinalParameters: [0], queryTimeout: 2 },
    ]);
  });

  it('[3.1.3] insert writes multi-row statements with DEFAULT for a missing column', async () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const native = new FakeSession();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    expect(native.statements).toEqual([
      {
        sql: 'INSERT INTO `events` (`id`, `kind`) VALUES (:p0, :p1), (:p2, DEFAULT)',
        options: { namedParameters: { p0: 1, p1: 'a', p2: 2 } },
      },
    ]);
  });

  it('[3.1.4] the options win over .native(...); a token logs in with it', () => {
    const db = ColumnarDatabricks.create()
      .configure(OPTIONS)
      .native({ socketTimeout: 5000, authType: 'databricks-oauth', ...{ host: 'other' } })
      .attach();
    expect(internals(db)._connectionOptions()).toEqual({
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
    expect(internals(oauth)._connectionOptions()).toEqual({
      host: 'x',
      path: '/p',
      authType: 'databricks-oauth',
      oauthClientId: 'id',
    });
  });

  it('[3.1.5] insert quotes each part of the table', async () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const native = new FakeSession();
    await internals(db).append(native, 'main.analytics.events', [{ id: 1 }]);
    await internals(db).append(native, 'x` (id) SELECT 1 --', [{ id: 1 }]);
    expect(native.statements.map((i) => i.sql)).toEqual([
      'INSERT INTO `main`.`analytics`.`events` (`id`) VALUES (:p0)',
      'INSERT INTO `x`` (id) SELECT 1 --` (`id`) VALUES (:p0)',
    ]);
  });

  it('[3.1.6] a session that expired is told apart from other errors, so it is renewed', () => {
    const db = ColumnarDatabricks.create().configure(OPTIONS).attach();
    const lost = internals(db).isSessionLost;
    expect(lost(new Error('The session was closed or has expired'))).toBe(true);
    expect(lost(new Error('Invalid SessionHandle: SessionHandle [0a1b]'))).toBe(true);
    expect(lost(new Error('Table not found'))).toBe(false);
    expect(lost(undefined)).toBe(false);
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.2.1] the main connection reads COLUMNAR_DATABRICKS_*, another name its own keys', () => {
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
    expect(main.$leyyo.options()).toMatchObject({
      host: 'dbc.cloud.databricks.com',
      path: '/sql/1.0/warehouses/abc',
      token: 'secret',
      catalog: 'main',
      schema: 'default',
      queryTimeoutMs: 5000,
    });
    expect(lake.$leyyo.options()).toMatchObject({
      host: 'other.cloud.databricks.com',
      path: '/sql/1.0/warehouses/def',
      token: undefined,
    });
  });

  it('[3.2.2] the host and the path are required: connect fails with the config error', async () => {
    vi.stubEnv('COLUMNAR_DATABRICKS_HOST', 'dbc.cloud.databricks.com');
    vi.stubEnv('COLUMNAR_DATABRICKS_PATH', undefined);
    const db = ColumnarDatabricks.create().configure(COLUMNAR_DATABRICKS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await expect(db.connect()).rejects.toBeInstanceOf(ConfigLoadError);
  });
});

describe('[3.3] sealed fields', () => {
  it('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarDatabricksConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['catalog', 'host', 'path', 'schema', 'token']);
  });
});
