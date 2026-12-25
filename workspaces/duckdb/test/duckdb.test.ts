import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { DuckDBInstance } from '@duckdb/node-api';
import type { DeveloperError } from '@leyyo/core';
import { config, envSource, logger, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarQueryError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar-testing';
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

describe('DuckDB', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t136] takes named parameters', async () => {
    const db = ColumnarDuckdb.create('named').configure({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT $a + $b AS total', { a: 1, b: 2 });
    testMatch.same(result.rows, [{ total: 3 }]);
    await db.close();
  });

  test('[columnar-t137] insert fills missing columns with their default and keeps nulls', async () => {
    const db = ColumnarDuckdb.create('defaults').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute("CREATE TABLE t (id INTEGER, kind VARCHAR DEFAULT 'plain', note VARCHAR)");
    await db.insert('main.t', [{ id: 1 }, { id: 2, kind: 'rare', note: null }]);
    const { rows } = await db.execute('SELECT * FROM t ORDER BY id');
    testMatch.same(rows, [
      { id: 1, kind: 'plain', note: null },
      { id: 2, kind: 'rare', note: null },
    ]);
    await db.close();
  });

  test('[columnar-t277] a close lets a short statement end, stops a long one and refuses those behind it, then closes', async () => {
    const db = ColumnarDuckdb.create('closing').configure({ file: ':memory:' }).attach();
    await db.connect();
    const outcomeOf = (call: Promise<unknown>): Promise<unknown> =>
      call.then(
        () => 'done',
        (e: unknown) => e,
      );
    const short = outcomeOf(db.execute('CREATE TABLE t AS SELECT * FROM range(1000)'));
    await testTool.settle(0);
    await db.close();
    assert.equal(await short, 'done');
    await db.connect();
    const long = outcomeOf(
      db.execute('SELECT count(*) FROM range(3000000000) a WHERE a.range % 7 = 3'),
    );
    const behind = outcomeOf(db.execute('SELECT 1'));
    await testTool.settle(50);
    await db.close();
    assert.ok((await long) instanceof ColumnarUnavailableError);
    assert.ok((await behind) instanceof ColumnarUnavailableError);
    await db.connect();
    testMatch.same((await db.execute('SELECT 1 AS n')).rows, [{ n: 1 }]);
    await db.close();
  }, 15_000);

  test('[columnar-t138] a value of the wrong type is ColumnarQueryError and loads no row', async () => {
    const db = ColumnarDuckdb.create('wrong').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    await assert.rejects(db.insert('t', [{ id: 1 }, { id: 'x' }]), ColumnarQueryError);
    testMatch.same((await db.execute('SELECT * FROM t')).rows, []);
    await db.close();
  });

  test('[columnar-t253] insert fills DATE and TIMESTAMP columns from ISO texts and Dates; a text that is no time fails', async () => {
    const db = ColumnarDuckdb.create('times').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute(
      'CREATE TABLE t (id INTEGER, d DATE, ts TIMESTAMP, tz TIMESTAMPTZ, ms TIMESTAMP_MS)',
    );
    await db.insert('t', [
      {
        id: 1,
        d: '2026-12-14',
        ts: '2026-12-14T10:20:30.123Z',
        tz: '2026-12-14T13:20:30+03:00',
        ms: '2026-12-14 10:20:30',
      },
      { id: 2, d: new Date('2026-01-02T00:00:00Z'), ts: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) },
    ]);
    const { rows } = await db.execute(
      'SELECT id, CAST(d AS VARCHAR) AS d, CAST(ts AS VARCHAR) AS ts, epoch_ms(tz) AS tz, CAST(ms AS VARCHAR) AS ms FROM t ORDER BY id',
    );
    testMatch.same(rows, [
      {
        id: 1,
        d: '2026-12-14',
        ts: '2026-12-14 10:20:30.123',
        tz: String(Date.UTC(2026, 11, 14, 10, 20, 30)),
        ms: '2026-12-14 10:20:30',
      },
      { id: 2, d: '2026-01-02', ts: '2026-01-02 03:04:05', tz: null, ms: null },
    ]);
    await assert.rejects(db.insert('t', [{ id: 3, d: 'not a date' }]), ColumnarQueryError);
    await db.close();
  });

  test('[columnar-t139] a statement longer than queryTimeoutMs is stopped', async () => {
    const db = ColumnarDuckdb.create('slow')
      .configure({ file: ':memory:', queryTimeoutMs: 50 })
      .attach();
    await db.connect();
    await assert.rejects(
      db.execute('SELECT count(*) FROM range(10000000000) a'),
      ColumnarTimeoutError,
    );
    await db.close();
  });

  test('[columnar-t140] a file that cannot be opened stops connect', async () => {
    const db = ColumnarDuckdb.create('missing')
      .configure({ file: '/nonexistent/dir/x.db' })
      .attach();
    await assert.rejects(db.connect(), ColumnarUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[columnar-t141] a table name with SQL in it is refused and changes nothing', async () => {
    const db = ColumnarDuckdb.create('hostile').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    const error = await testTool.rejectionOf(db.insert('t LIMIT 0; DROP TABLE t; --', [{ id: 1 }]));
    assert.equal((error as DeveloperError).code, 'leyyo.columnar.invalid-table');
    await db.insert('T', [{ id: 1 }]);
    testMatch.same((await db.execute('SELECT * FROM t')).rows, [{ id: 1 }]);
    await db.close();
  });

  test('[columnar-t142] 64-bit and larger integers come back as strings, also in lists and structs', async () => {
    const db = ColumnarDuckdb.create('wide').configure({ file: ':memory:' }).attach();
    await db.connect();
    const { rows } = await db.execute(
      "SELECT 9007199254740993::BIGINT AS big, 170141183460469231731687303715884105727::HUGEINT AS huge, 1::INTEGER AS small, [2::BIGINT] AS list, {'n': 3::BIGINT} AS struct",
    );
    testMatch.same(rows, [
      {
        big: '9007199254740993',
        huge: '170141183460469231731687303715884105727',
        small: 1,
        list: ['2'],
        struct: { n: '3' },
      },
    ]);
    assert.doesNotThrow(() => JSON.stringify(rows));
    await db.close();
  });

  test('[columnar-t143] insert refuses a key that is no column of the table and loads nothing', async () => {
    const db = ColumnarDuckdb.create('keys').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER)');
    const error = await testTool.rejectionOf(db.insert('t', [{ id: 1 }, { id: 2, idd: 3 }]));
    assert.ok(error instanceof ColumnarQueryError);
    testMatch.like(error.params, { table: 't', columns: ['idd'] });
    testMatch.same((await db.execute('SELECT * FROM t')).rows, []);
    await db.close();
  });

  test('[columnar-t144] a statement that times out stops only itself, not one waiting behind it', async () => {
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
    await assert.rejects(slow, ColumnarTimeoutError);
    testMatch.same((await quick).rows, [{ answer: 42 }]);
    // One connection runs one statement at a time: the quick one waited, and its own time only
    // started when it ran, so the interrupt of the slow one never reached it.
    testMatch.same(settled, ['slow', 'quick']);
    await db.close();
  });

  test('[columnar-t145] with queryTimeoutMs a transaction, a temporary table and SET stay on the one connection', async () => {
    const db = ColumnarDuckdb.create('session')
      .configure({ file: ':memory:', queryTimeoutMs: 5000 })
      .attach();
    await db.connect();
    await db.execute('SET threads = 1');
    testMatch.same((await db.execute("SELECT current_setting('threads') AS n")).rows, [{ n: '1' }]);
    await db.execute('CREATE TEMP TABLE scratch (id INTEGER)');
    await db.execute('BEGIN');
    await db.execute('INSERT INTO scratch VALUES (1)');
    await db.execute('ROLLBACK');
    await db.execute('BEGIN');
    await db.execute('INSERT INTO scratch VALUES (2)');
    await db.execute('COMMIT');
    testMatch.same((await db.execute('SELECT id FROM scratch')).rows, [{ id: 2 }]);
    await db.close();
  });

  test('[columnar-t146] after a statement timed out the same connection goes on; in a transaction it must be rolled back', async () => {
    const db = ColumnarDuckdb.create('after')
      .configure({ file: ':memory:', queryTimeoutMs: 100 })
      .attach();
    await db.connect();
    const native = db.native;
    await db.execute('CREATE TEMP TABLE kept (id INTEGER)');
    await assert.rejects(
      db.execute('SELECT count(*) FROM range(10000000000) a'),
      ColumnarTimeoutError,
    );
    assert.equal(db.native, native);
    testMatch.same((await db.execute('SELECT count(*)::INTEGER AS n FROM kept')).rows, [{ n: 0 }]);
    await db.execute('BEGIN');
    await assert.rejects(
      db.execute('SELECT count(*) FROM range(10000000000) a'),
      ColumnarTimeoutError,
    );
    await db.execute('ROLLBACK');
    testMatch.same((await db.execute('SELECT 1 AS one')).rows, [{ one: 1 }]);
    await db.close();
  });

  test('[columnar-t147] an interrupt that throws in the timer is logged as a warning and never ends the process', async () => {
    const db = ColumnarDuckdb.create('closing')
      .configure({ file: ':memory:', queryTimeoutMs: 10 })
      .attach();
    const internals = db as unknown as {
      _serial<T>(native: unknown, call: () => Promise<T>): Promise<T>;
    };
    // A connection closed while its call runs: DuckDB refuses the interrupt then.
    const native = {
      interrupt: (): never => {
        throw new ColumnarQueryError({ connection: 'closing', op: 'interrupt' });
      },
    };
    const lines = logger.$testCapture();
    try {
      const answer = await internals._serial(native, () => testTool.settle(50).then(() => 7));
      assert.equal(answer, 7);
      assert.equal(
        lines.filter(
          (l) => l.message === 'A timed-out statement could not be stopped on the server',
        ).length,
        1,
      );
    } finally {
      logger.$testReset();
    }
  });
});

describe('config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[columnar-t148] the main database reads COLUMNAR_DUCKDB_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_DUCKDB_FILE', ':memory:');
    vi.stubEnv('COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_DUCKDB_IS_READ_ONLY', undefined);
    vi.stubEnv('COLUMNAR_DUCKDB_REPORTS_FILE', './reports.duckdb');
    vi.stubEnv('COLUMNAR_DUCKDB_REPORTS_IS_READ_ONLY', 'true');
    const main = ColumnarDuckdb.create().configure(COLUMNAR_DUCKDB_CONFIG).attach();
    const reports = ColumnarDuckdb.create('reports').configure(COLUMNAR_DUCKDB_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), { file: ':memory:', queryTimeoutMs: 5000 });
    assert.equal(main.$leyyo.options().isReadOnly, undefined);
    testMatch.like(reports.$leyyo.options(), {
      file: './reports.duckdb',
      isReadOnly: true,
    });
  });

  test('[columnar-t149] opens from the config at bootstrap, with the configuration of .native(...)', async () => {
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
    testMatch.same(rows, [{ value: '2' }]);
    await db.close();
  });
});

describe('sealed fields', () => {
  test('[columnar-t150] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarDuckdbConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['file', 'isReadOnly']);
  });
});

describe('settings out of range', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
  });

  test('[columnar-t151] a time outside 0..2147483647 ms fails the config load', () => {
    config.load({
      sources: [
        testTool.source(
          { COLUMNAR_DUCKDB_FILE: ':memory:', COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS: '2147483648' },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(ColumnarDuckdbConfig));
  });
});

describe('a DuckDB connection opened while the one before it closes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    columnars.$testReset();
  });

  test('[columnar-t287] the close takes its own database only and does not wait for the new one', async () => {
    const closed = vi.spyOn(DuckDBInstance.prototype, 'closeSync');
    const db = ColumnarDuckdb.create('again').configure({ file: ':memory:' }).attach();
    await db.connect();
    const slow = 'SELECT count(*) FROM range(3000000000) a WHERE a.range % 7 = 3';
    const long = db.execute(slow).catch((e: unknown) => e);
    await testTool.settle(20);
    const closing = db.close();
    await db.connect();
    // The new connection works at once, though the old one still runs its statement.
    testMatch.same((await db.execute('SELECT 1 AS n')).rows, [{ n: 1 }]);
    assert.equal(closed.mock.calls.length, 0);
    await closing;
    assert.ok((await long) instanceof ColumnarUnavailableError);
    testMatch.same((await db.execute('SELECT 2 AS n')).rows, [{ n: 2 }]);
    await db.close();
    assert.equal(closed.mock.calls.length, 2);
    assert.equal(new Set(closed.mock.contexts).size, 2);
  }, 15_000);
});
