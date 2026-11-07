import { afterEach, describe, expect, it } from 'vitest';
import { ClickHouseError } from '@clickhouse/client';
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
import { ClickhouseDatabase } from '@leyyo/columnar-clickhouse';

// Runs against a real server when CLICKHOUSE_URL is set
// (http://user:password@host:8123/database); skipped otherwise.
const url = process.env['CLICKHOUSE_URL'];

describe.skipIf(url === undefined)('[2] ClickHouse server', () => {
  columnarSuite(2, {
    attach: (name) =>
      ClickhouseDatabase.create(name)
        .clickhouse({ url: url ?? '' })
        .attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id UInt32, name String) ENGINE = MergeTree ORDER BY id`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ({id:UInt32}, {name:String})`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      params: (id, name) => ({ id, name }),
      countsAffected: false,
    },
  });
});

describe.skipIf(url === undefined)('[3] ClickHouse server, own behaviour', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[3.1] runs a select after comments and keeps 64-bit integers exact', async () => {
    const db = ClickhouseDatabase.create('read')
      .clickhouse({ url: url ?? '' })
      .attach();
    await db.connect();
    const result = await db.execute<{ big: string }>(
      '-- the biggest UInt64\n/* as text */ SELECT toUInt64(18446744073709551615) AS big',
    );
    expect(result.rows).toEqual([{ big: '18446744073709551615' }]);
    await db.close();
  });

  it('[3.2] wrong credentials stop connect with ColumnarAuthenticationError', async () => {
    const wrong = new URL(url ?? '');
    wrong.password = 'wrong-password';
    const db = ClickhouseDatabase.create('auth').clickhouse({ url: wrong }).attach();
    await expect(db.connect()).rejects.toThrow(ColumnarAuthenticationError);
  });

  it('[3.3] a statement longer than queryTimeoutMs is stopped', async () => {
    const db = ClickhouseDatabase.create('slow')
      .columnar({ queryTimeoutMs: 1000 })
      .clickhouse({ url: url ?? '' })
      .attach();
    await db.connect();
    await expect(db.execute('SELECT sleepEachRow(1) FROM numbers(3)')).rejects.toThrow(
      ColumnarUnavailableError,
    );
    await db.close();
  });

  it('[3.4] positional parameters are refused', async () => {
    const db = ClickhouseDatabase.create('positional')
      .clickhouse({ url: url ?? '' })
      .attach();
    await db.connect();
    await expect(db.execute('SELECT {a:UInt8}', [1])).rejects.toThrow(DeveloperError);
    await db.close();
  });
});

describe('[4.1] ClickHouse without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const error = (code: string): ClickHouseError =>
    new ClickHouseError({ message: `failed (${code})`, code, type: 'SELEC' });

  it('[4.1.1] maps the error codes of ClickHouse, whatever the type says', () => {
    const db = ClickhouseDatabase.create().clickhouse({}).attach();
    const cases: [string, unknown][] = [
      ['62', ColumnarQueryError],
      ['60', ColumnarQueryError],
      ['47', ColumnarQueryError],
      ['516', ColumnarAuthenticationError],
      ['497', ColumnarAuthenticationError],
      ['202', ColumnarQuotaError],
      ['241', ColumnarQuotaError],
      ['159', ColumnarUnavailableError],
      ['49', ColumnarDatabaseError],
    ];
    for (const [code, cls] of cases) {
      expect(db.mapError(error(code)), code).toBeInstanceOf(cls);
    }
  });

  it('[4.1.2] socket errors and timeouts of the client are ColumnarUnavailableError', () => {
    const db = ClickhouseDatabase.create().clickhouse({}).attach();
    const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    expect(db.mapError(refused)).toBeInstanceOf(ColumnarUnavailableError);
    expect(db.mapError(new Error('Timeout error.'))).toBeInstanceOf(ColumnarUnavailableError);
  });

  it('[4.1.3] a server that cannot be reached stops connect', async () => {
    const db = ClickhouseDatabase.create()
      .columnar({ queryTimeoutMs: 1000 })
      .clickhouse({ url: 'http://127.0.0.1:1' })
      .attach();
    await expect(db.connect()).rejects.toThrow(ColumnarUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
