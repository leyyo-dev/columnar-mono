import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { ClickHouseError } from '@clickhouse/client';
import {
  config,
  ConfigLoadError,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  sourceHookTool,
  type SourceOpened,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  COLUMNAR_CLICKHOUSE_CONFIG,
  ColumnarClickhouse,
  ColumnarClickhouseConfig,
  type ColumnarClickhouseOptions,
} from '@leyyo/columnar-clickhouse';

// Runs against a real server when COLUMNAR_CLICKHOUSE_URL is set (http://localhost:8123), with
// _USER, _PASSWORD and _DATABASE as the server needs; skipped otherwise.
const env = testTool.envOf('COLUMNAR_CLICKHOUSE');
const url = env['url'];
const options: ColumnarClickhouseOptions = {
  url: url ?? '',
  user: env['user'],
  password: env['password'],
  database: env['database'],
};

describe.skipIf(url === undefined)('[2] ClickHouse server', () => {
  columnarSuite(2, {
    attach: (name) => ColumnarClickhouse.create(name).configure(options).attach(),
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

  test('[3.1] runs a select after comments and keeps 64-bit integers exact', async () => {
    const db = ColumnarClickhouse.create('read').configure(options).attach();
    await db.connect();
    const result = await db.execute<{ big: string }>(
      '-- the biggest UInt64\n/* as text */ SELECT toUInt64(18446744073709551615) AS big',
    );
    testMatch.same(result.rows, [{ big: '18446744073709551615' }]);
    await db.close();
  });

  test('[3.2] wrong credentials stop connect with ColumnarAuthenticationError', async () => {
    const db = ColumnarClickhouse.create('auth')
      .configure({ ...options, user: options.user ?? 'default', password: 'wrong-password' })
      .attach();
    await assert.rejects(db.connect(), ColumnarAuthenticationError);
  });

  test('[3.3] a statement longer than queryTimeoutMs is stopped', async () => {
    const db = ColumnarClickhouse.create('slow')
      .configure({ ...options, queryTimeoutMs: 1000 })
      .attach();
    await db.connect();
    await assert.rejects(
      db.execute('SELECT sleepEachRow(1) FROM numbers(3)'),
      ColumnarTimeoutError,
    );
    await db.close();
  });

  test('[3.4] positional parameters are refused', async () => {
    const db = ColumnarClickhouse.create('positional').configure(options).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT {a:UInt8}', [1]), DeveloperError);
    await db.close();
  });
});

describe('[4.1] ClickHouse without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const error = (code: string): ClickHouseError =>
    new ClickHouseError({ message: `failed (${code})`, code, type: 'SELEC' });

  test('[4.1.1] maps the error codes of ClickHouse, whatever the type says', () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const cases: [string, abstract new (...args: never[]) => object][] = [
      ['62', ColumnarQueryError],
      ['60', ColumnarQueryError],
      ['47', ColumnarQueryError],
      ['516', ColumnarAuthenticationError],
      ['497', ColumnarAuthenticationError],
      ['202', ColumnarQuotaError],
      ['241', ColumnarQuotaError],
      ['159', ColumnarTimeoutError],
      ['209', ColumnarTimeoutError],
      ['236', ColumnarDatabaseError],
      ['394', ColumnarTimeoutError],
      ['49', ColumnarDatabaseError],
    ];
    for (const [code, cls] of cases) {
      assert.ok(db.mapError(error(code)) instanceof cls, code);
    }
  });

  test('[4.1.2] socket errors of the client are ColumnarUnavailableError; its timeout is ColumnarTimeoutError', () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    assert.ok(db.mapError(refused) instanceof ColumnarUnavailableError);
    assert.ok(db.mapError(new Error('socket hang up')) instanceof ColumnarUnavailableError);
    // A request over request_timeout (queryTimeoutMs) fails that statement only (2026-11-15).
    const late = db.mapError(new Error('Timeout error.'));
    assert.ok(late instanceof ColumnarTimeoutError);
    assert.ok(!(late instanceof ColumnarUnavailableError));
  });

  test('[4.1.3] a server that cannot be reached stops connect', async () => {
    const db = ColumnarClickhouse.create()
      .configure({ url: 'http://127.0.0.1:1', queryTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), ColumnarUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[4.1.4] insert quotes each part of the table it gives the client', async () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const tables: string[] = [];
    const native = {
      insert: (params: { table: string }): Promise<void> => {
        tables.push(params.table);
        return Promise.resolve();
      },
    };
    const append = (table: string): Promise<void> =>
      (
        db as unknown as {
          append(n: unknown, t: string, rows: readonly Record<string, unknown>[]): Promise<void>;
        }
      ).append(native, table, [{ id: 1 }]);
    await append('analytics.events');
    await append('x` SELECT 1 \\`');
    testMatch.same(tables, ['`analytics`.`events`', '`x\\` SELECT 1 \\\\\\``']);
  });
});

describe('[4.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[4.2.1] the main database reads COLUMNAR_CLICKHOUSE_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_CLICKHOUSE_URL', 'http://ch:8123');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_USER', 'ada');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_PASSWORD', 'secret');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_DATABASE', 'app');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_QUERY_TIMEOUT_MS', '5000');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_EVENTS_URL', 'https://events:8443');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_EVENTS_USER', undefined);
    vi.stubEnv('COLUMNAR_CLICKHOUSE_EVENTS_PASSWORD', undefined);
    vi.stubEnv('COLUMNAR_CLICKHOUSE_EVENTS_DATABASE', undefined);
    vi.stubEnv('COLUMNAR_CLICKHOUSE_EVENTS_QUERY_TIMEOUT_MS', undefined);
    const main = ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
    const events = ColumnarClickhouse.create('events')
      .configure(COLUMNAR_CLICKHOUSE_CONFIG)
      .attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      url: 'http://ch:8123',
      user: 'ada',
      password: 'secret',
      database: 'app',
      queryTimeoutMs: 5000,
    });
    testMatch.like(events.$leyyo.options(), { url: 'https://events:8443' });
    assert.equal(events.$leyyo.options().user, undefined);
  });

  test('[4.2.2] a missing COLUMNAR_CLICKHOUSE_URL fails at bootstrap, not at attach', () => {
    vi.stubEnv('COLUMNAR_CLICKHOUSE_URL', undefined);
    const db = ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    assert.throws(() => db.$leyyo.options(), ConfigLoadError);
  });
});

describe('[4.3] hooks', () => {
  afterEach(() => {
    columnars.$testReset();
    vi.restoreAllMocks();
  });

  test('[4.3.1] a @Secret field given in options goes out as a digest, never in clear', async () => {
    // No server: the client is not created, only the base's open and close run.
    const proto = ColumnarClickhouse.prototype as unknown as {
      open(): Promise<unknown>;
      shut(): Promise<void>;
    };
    vi.spyOn(proto, 'open').mockResolvedValue({});
    vi.spyOn(proto, 'shut').mockResolvedValue(undefined);
    const key = { id: 'k1', secret: 'hook-key' };
    const opened: SourceOpened[] = [];
    columnars.hook({ opened: (e) => void opened.push(e) }, { digestKey: key });
    const db = ColumnarClickhouse.create()
      .configure({ url: 'http://ch:8123', user: 'ada', password: 'Fener77!!' })
      .attach();
    await db.connect();
    await db.close();
    await testTool.settle(0);
    testMatch.like(opened[0], {
      area: 'columnar',
      tech: 'clickhouse',
      given: 'options',
      fields: { url: 'http://ch:8123', user: 'ada' },
    });
    testMatch.same(opened[0]?.fields['password'], sourceHookTool.digest('Fener77!!', key));
    assert.ok(!JSON.stringify(opened).includes('Fener77'));
  });
});

describe('[4.4] sealed fields', () => {
  test('[4.4.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarClickhouseConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['database', 'password', 'url', 'user']);
  });
});
