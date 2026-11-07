import { afterEach, describe, expect, it } from 'vitest';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  columnars,
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import { DatabricksDatabase, type DatabricksOptions } from '@leyyo/columnar-databricks';

// Runs against a SQL warehouse when DATABRICKS_URL is set
// (databricks://token:<token>@host/sql/1.0/warehouses/<id>?catalog=main&schema=default);
// skipped otherwise.
const url = process.env['DATABRICKS_URL'];

/** The options of a Databricks URL. */
function optionsOf(value: string): DatabricksOptions {
  const parsed = new URL(value);
  const catalog = parsed.searchParams.get('catalog');
  const schema = parsed.searchParams.get('schema');
  return {
    connection: {
      host: parsed.hostname,
      path: parsed.pathname,
      token: decodeURIComponent(parsed.password),
    },
    ...(catalog === null ? {} : { catalog }),
    ...(schema === null ? {} : { schema }),
  };
}

describe.skipIf(url === undefined)('[2] Databricks', () => {
  columnarSuite(2, {
    attach: (name) =>
      DatabricksDatabase.create(name)
        .databricks(optionsOf(url ?? ''))
        .attach(),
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
  run(native: unknown, sql: string, params?: ColumnarParams): Promise<ColumnarResult>;
  append(native: unknown, table: string, rows: readonly ColumnarRow[]): Promise<void>;
}

const OPTIONS: DatabricksOptions = { connection: { host: 'x', path: '/p', token: 't' } };

describe('[3.1] Databricks without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: DatabricksDatabase): Internals => db as unknown as Internals;

  it('[3.1.1] maps SQLSTATEs, operation states, HTTP statuses and the errors of the driver', () => {
    const db = DatabricksDatabase.create().databricks(OPTIONS).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
      [error({ sqlState: '42P01' }), ColumnarQueryError],
      [error({ sqlState: '42601' }), ColumnarQueryError],
      [error({ sqlState: '42501' }), ColumnarAuthenticationError],
      [error({ errorCode: 'ERROR', response: { sqlState: '22012' } }), ColumnarQueryError],
      [error({ errorCode: 'TIMEOUT' }), ColumnarUnavailableError],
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
    const db = DatabricksDatabase.create()
      .columnar({ queryTimeoutMs: 1500 })
      .databricks(OPTIONS)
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
    const db = DatabricksDatabase.create().databricks(OPTIONS).attach();
    const native = new FakeSession();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    expect(native.statements).toEqual([
      {
        sql: 'INSERT INTO events (`id`, `kind`) VALUES (:p0, :p1), (:p2, DEFAULT)',
        options: { namedParameters: { p0: 1, p1: 'a', p2: 2 } },
      },
    ]);
  });
});
