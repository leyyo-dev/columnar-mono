import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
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
import { SnowflakeDatabase } from '@leyyo/columnar-snowflake';
import type { ConnectionOptions, StatementOption } from 'snowflake-sdk';

// Runs against Snowflake when SNOWFLAKE_URL is set
// (snowflake://user:password@account/database/schema?warehouse=WH&role=ROLE); skipped otherwise.
const url = process.env['SNOWFLAKE_URL'];

/** The connection options of a Snowflake URL. */
function optionsOf(value: string): ConnectionOptions {
  const parsed = new URL(value);
  const [database, schema] = parsed.pathname.slice(1).split('/');
  const warehouse = parsed.searchParams.get('warehouse');
  const role = parsed.searchParams.get('role');
  return {
    account: parsed.hostname,
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ...(database === undefined || database === '' ? {} : { database }),
    ...(schema === undefined || schema === '' ? {} : { schema }),
    ...(warehouse === null ? {} : { warehouse }),
    ...(role === null ? {} : { role }),
  };
}

describe.skipIf(url === undefined)('[2] Snowflake', () => {
  columnarSuite(2, {
    attach: (name) =>
      SnowflakeDatabase.create(name)
        .snowflake(optionsOf(url ?? ''))
        .attach(),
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

/** A connection of snowflake-sdk that runs nothing: it records the statements. */
class FakeConnection {
  readonly statements: StatementOption[] = [];
  rows: unknown[] = [];
  updated = -1;

  execute(options: StatementOption): void {
    this.statements.push(options);
    options.complete?.(undefined, { getNumUpdatedRows: () => this.updated } as never, this.rows);
  }
}

/** The protected members of a connection the tests call with a fake client. */
interface Internals {
  run(native: unknown, sql: string, params?: ColumnarParams): Promise<ColumnarResult>;
  append(native: unknown, table: string, rows: readonly ColumnarRow[]): Promise<void>;
}

describe('[3.1] Snowflake without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const internals = (db: SnowflakeDatabase): Internals => db as unknown as Internals;

  it('[3.1.1] maps server codes, SQLSTATEs and the codes of the SDK', () => {
    const db = SnowflakeDatabase.create().snowflake({ account: 'x' }).attach();
    const error = (fields: Record<string, unknown>): Error =>
      Object.assign(new Error('failed'), fields);
    const cases: [Error, unknown][] = [
      [error({ code: '001003', sqlState: '42000' }), ColumnarQueryError],
      [error({ code: '002003', sqlState: '42S02' }), ColumnarQueryError],
      [error({ code: '100038', sqlState: '22018' }), ColumnarQueryError],
      [error({ code: '003001', sqlState: '42501' }), ColumnarAuthenticationError],
      [error({ code: 390100, sqlState: '08004' }), ColumnarAuthenticationError],
      [error({ code: '000630', sqlState: '57014' }), ColumnarUnavailableError],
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
    const db = SnowflakeDatabase.create().snowflake({ account: 'x' }).attach();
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
    const db = SnowflakeDatabase.create().snowflake({ account: 'x' }).attach();
    await expect(internals(db).run(new FakeConnection(), 'SELECT :a', { a: 1 })).rejects.toThrow(
      DeveloperError,
    );
  });

  it('[3.1.4] insert binds every row to one statement; a missing column binds NULL', async () => {
    const db = SnowflakeDatabase.create().snowflake({ account: 'x' }).attach();
    const native = new FakeConnection();
    await internals(db).append(native, 'events', [{ id: 1, kind: 'a' }, { id: 2 }]);
    expect(native.statements.map((i) => [i.sqlText, i.binds])).toEqual([
      [
        'INSERT INTO events ("id", "kind") VALUES (?, ?)',
        [
          [1, 'a'],
          [2, null],
        ],
      ],
    ]);
  });

  it('[3.1.5] queryTimeoutMs is the statement timeout of every statement', async () => {
    const db = SnowflakeDatabase.create()
      .columnar({ queryTimeoutMs: 1500 })
      .snowflake({ account: 'x' })
      .attach();
    const native = new FakeConnection();
    await internals(db).run(native, 'SELECT 1');
    expect(native.statements[0]?.parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 2 });
  });
});
