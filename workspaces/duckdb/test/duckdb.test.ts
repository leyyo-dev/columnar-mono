import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, envSource } from '@leyyo/core';
import { ColumnarQueryError, ColumnarUnavailableError, columnars } from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import { COLUMNAR_DUCKDB_CONFIG, ColumnarDuckdb } from '@leyyo/columnar-duckdb';

// DuckDB runs in memory, so the shared suite always runs.
columnarSuite(2, {
  attach: (name) => ColumnarDuckdb.create(name).configure({ file: ':memory:' }).attach(),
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
    const db = ColumnarDuckdb.create('named').configure({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT $a + $b AS total', { a: 1, b: 2 });
    expect(result.rows).toEqual([{ total: 3 }]);
    await db.close();
  });

  it('[3.1.2] insert fills missing columns with their default and keeps nulls', async () => {
    const db = ColumnarDuckdb.create('defaults').configure({ file: ':memory:' }).attach();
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
    const db = ColumnarDuckdb.create('wrong').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    await expect(db.insert('t', [{ id: 1 }, { id: 'x' }])).rejects.toThrow(ColumnarQueryError);
    expect((await db.execute('SELECT * FROM t')).rows).toEqual([]);
    await db.close();
  });

  it('[3.1.4] a statement longer than queryTimeoutMs is stopped', async () => {
    const db = ColumnarDuckdb.create('slow')
      .configure({ file: ':memory:', queryTimeoutMs: 50 })
      .attach();
    await db.connect();
    await expect(db.execute('SELECT count(*) FROM range(10000000000) a')).rejects.toThrow(
      ColumnarUnavailableError,
    );
    await db.close();
  });

  it('[3.1.5] a file that cannot be opened stops connect', async () => {
    const db = ColumnarDuckdb.create('missing')
      .configure({ file: '/nonexistent/dir/x.db' })
      .attach();
    await expect(db.connect()).rejects.toThrow(ColumnarUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.2.1] the main database reads COLUMNAR_DUCKDB_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_DUCKDB_FILE', ':memory:');
    vi.stubEnv('COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_DUCKDB_IS_READ_ONLY', undefined);
    vi.stubEnv('COLUMNAR_DUCKDB_REPORTS_FILE', './reports.duckdb');
    vi.stubEnv('COLUMNAR_DUCKDB_REPORTS_IS_READ_ONLY', 'true');
    const main = ColumnarDuckdb.create().configure(COLUMNAR_DUCKDB_CONFIG).attach();
    const reports = ColumnarDuckdb.create('reports').configure(COLUMNAR_DUCKDB_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({ file: ':memory:', queryTimeoutMs: 5000 });
    expect(main.$leyyo.options().isReadOnly).toBeUndefined();
    expect(reports.$leyyo.options()).toMatchObject({
      file: './reports.duckdb',
      isReadOnly: true,
    });
  });

  it('[3.2.2] opens from the config at bootstrap, with the configuration of .native(...)', async () => {
    vi.stubEnv('COLUMNAR_DUCKDB_FILE', ':memory:');
    const db = ColumnarDuckdb.create()
      .configure(COLUMNAR_DUCKDB_CONFIG)
      .native({ threads: '2' })
      .attach();
    config.load({ sources: [envSource()] });
    await db.connect();
    const { rows } = await db.execute<{ value: string }>(
      "SELECT current_setting('threads')::VARCHAR AS value",
    );
    expect(rows).toEqual([{ value: '2' }]);
    await db.close();
  });
});
