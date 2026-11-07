import { afterEach, describe, expect, it } from 'vitest';
import { ColumnarQueryError, ColumnarUnavailableError, columnars } from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import { DuckdbDatabase } from '@leyyo/columnar-duckdb';

// DuckDB runs in memory, so the shared suite always runs.
columnarSuite(2, {
  attach: (name) => DuckdbDatabase.create(name).duckdb({ file: ':memory:' }).attach(),
  dialect: {
    create: (t) => `CREATE TABLE ${t} (id INTEGER, name VARCHAR)`,
    drop: (t) => `DROP TABLE ${t}`,
    insert: (t) => `INSERT INTO ${t} (id, name) VALUES (?, ?)`,
    selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
    params: (id, name) => [id, name],
    countsAffected: true,
  },
});

describe('[3.1] DuckDB', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  it('[3.1.1] takes named parameters', async () => {
    const db = DuckdbDatabase.create('named').duckdb({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT $a + $b AS total', { a: 1, b: 2 });
    expect(result.rows).toEqual([{ total: 3 }]);
    await db.close();
  });

  it('[3.1.2] insert fills missing columns with their default and keeps nulls', async () => {
    const db = DuckdbDatabase.create('defaults').duckdb({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute("CREATE TABLE t (id INTEGER, kind VARCHAR DEFAULT 'plain', note VARCHAR)");
    await db.insert('main.t', [{ id: 1 }, { id: 2, kind: 'rare', note: null }]);
    const { rows } = await db.execute('SELECT * FROM t ORDER BY id');
    expect(rows).toEqual([
      { id: 1, kind: 'plain', note: null },
      { id: 2, kind: 'rare', note: null },
    ]);
    await db.close();
  });

  it('[3.1.3] a value of the wrong type is ColumnarQueryError and loads no row', async () => {
    const db = DuckdbDatabase.create('wrong').duckdb({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    await expect(db.insert('t', [{ id: 1 }, { id: 'x' }])).rejects.toThrow(ColumnarQueryError);
    expect((await db.execute('SELECT * FROM t')).rows).toEqual([]);
    await db.close();
  });

  it('[3.1.4] a statement longer than queryTimeoutMs is stopped', async () => {
    const db = DuckdbDatabase.create('slow')
      .columnar({ queryTimeoutMs: 50 })
      .duckdb({ file: ':memory:' })
      .attach();
    await db.connect();
    await expect(db.execute('SELECT count(*) FROM range(10000000000) a')).rejects.toThrow(
      ColumnarUnavailableError,
    );
    await db.close();
  });

  it('[3.1.5] a file that cannot be opened stops connect', async () => {
    const db = DuckdbDatabase.create('missing').duckdb({ file: '/nonexistent/dir/x.db' }).attach();
    await expect(db.connect()).rejects.toThrow(ColumnarUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
