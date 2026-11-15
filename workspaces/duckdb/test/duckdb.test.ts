import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeveloperError } from '@leyyo/core';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  ColumnarQueryError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  COLUMNAR_DUCKDB_CONFIG,
  ColumnarDuckdb,
  ColumnarDuckdbConfig,
} from '@leyyo/columnar-duckdb';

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
      ColumnarTimeoutError,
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

  it('[3.1.6] a table name with SQL in it is refused and changes nothing', async () => {
    const db = ColumnarDuckdb.create('hostile').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    const error = await testTool.rejectionOf(db.insert('t LIMIT 0; DROP TABLE t; --', [{ id: 1 }]));
    expect((error as DeveloperError).code).toBe('leyyo.columnar.invalid-table');
    await db.insert('T', [{ id: 1 }]);
    expect((await db.execute('SELECT * FROM t')).rows).toEqual([{ id: 1 }]);
    await db.close();
  });

  it('[3.1.7] 64-bit and larger integers come back as strings, also in lists and structs', async () => {
    const db = ColumnarDuckdb.create('wide').configure({ file: ':memory:' }).attach();
    await db.connect();
    const { rows } = await db.execute(
      "SELECT 9007199254740993::BIGINT AS big, 170141183460469231731687303715884105727::HUGEINT AS huge, 1::INTEGER AS small, [2::BIGINT] AS list, {'n': 3::BIGINT} AS struct",
    );
    expect(rows).toEqual([
      {
        big: '9007199254740993',
        huge: '170141183460469231731687303715884105727',
        small: 1,
        list: ['2'],
        struct: { n: '3' },
      },
    ]);
    expect(() => JSON.stringify(rows)).not.toThrow();
    await db.close();
  });

  it('[3.1.8] insert refuses a key that is no column of the table and loads nothing', async () => {
    const db = ColumnarDuckdb.create('keys').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    const error = await testTool.rejectionOf(db.insert('t', [{ id: 1 }, { id: 2, idd: 3 }]));
    expect(error).toBeInstanceOf(ColumnarQueryError);
    expect((error as ColumnarQueryError).params).toMatchObject({ table: 't', columns: ['idd'] });
    expect((await db.execute('SELECT * FROM t')).rows).toEqual([]);
    await db.close();
  });

  it('[3.1.9] a statement that times out stops only itself, not one waiting behind it', async () => {
    const db = ColumnarDuckdb.create('beside')
      .configure({ file: ':memory:', queryTimeoutMs: 300 })
      .attach();
    await db.connect();
    const settled: string[] = [];
    const slow = db.execute('SELECT count(*) FROM range(10000000000) a').finally(() => {
      settled.push('slow');
    });
    const quick = db.execute('SELECT 42 AS answer').finally(() => {
      settled.push('quick');
    });
    await expect(slow).rejects.toThrow(ColumnarTimeoutError);
    expect((await quick).rows).toEqual([{ answer: 42 }]);
    // One connection runs one statement at a time: the quick one waited, and its own time only
    // started when it ran, so the interrupt of the slow one never reached it.
    expect(settled).toEqual(['slow', 'quick']);
    await db.close();
  });

  it('[3.1.10] with queryTimeoutMs a transaction, a temporary table and SET stay on the one connection', async () => {
    const db = ColumnarDuckdb.create('session')
      .configure({ file: ':memory:', queryTimeoutMs: 5000 })
      .attach();
    await db.connect();
    await db.execute('SET threads = 1');
    expect((await db.execute("SELECT current_setting('threads') AS n")).rows).toEqual([{ n: '1' }]);
    await db.execute('CREATE TEMP TABLE scratch (id INTEGER)');
    await db.execute('BEGIN');
    await db.execute('INSERT INTO scratch VALUES (1)');
    await db.execute('ROLLBACK');
    await db.execute('BEGIN');
    await db.execute('INSERT INTO scratch VALUES (2)');
    await db.execute('COMMIT');
    expect((await db.execute('SELECT id FROM scratch')).rows).toEqual([{ id: 2 }]);
    await db.close();
  });

  it('[3.1.11] after a statement timed out the same connection goes on; in a transaction it must be rolled back', async () => {
    const db = ColumnarDuckdb.create('after')
      .configure({ file: ':memory:', queryTimeoutMs: 100 })
      .attach();
    await db.connect();
    const native = db.native;
    await db.execute('CREATE TEMP TABLE kept (id INTEGER)');
    await expect(db.execute('SELECT count(*) FROM range(10000000000) a')).rejects.toThrow(
      ColumnarTimeoutError,
    );
    expect(db.native).toBe(native);
    expect((await db.execute('SELECT count(*)::INTEGER AS n FROM kept')).rows).toEqual([{ n: 0 }]);
    await db.execute('BEGIN');
    await expect(db.execute('SELECT count(*) FROM range(10000000000) a')).rejects.toThrow(
      ColumnarTimeoutError,
    );
    await db.execute('ROLLBACK');
    expect((await db.execute('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    await db.close();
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

describe('[3.3] sealed fields', () => {
  it('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarDuckdbConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['file', 'isReadOnly']);
  });
});
