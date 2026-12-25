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
  Logger,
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
import { columnarSuite } from '@leyyo/columnar-testing';
import {
  COLUMNAR_CLICKHOUSE_CONFIG,
  ColumnarClickhouse,
  ColumnarClickhouseConfig,
  type ColumnarClickhouseOptions,
} from '@leyyo/columnar-clickhouse';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when COLUMNAR_CLICKHOUSE_URL is set (ly-clickhouse:
// http://localhost:38123), with _USER, _PASSWORD and _DATABASE as the server needs; skipped
// otherwise.
const env = testTool.envOf('COLUMNAR_CLICKHOUSE');
const url = env['url'];
const options: ColumnarClickhouseOptions = {
  url: url ?? '',
  user: env['user'],
  password: env['password'],
  database: env['database'],
};

describe.skipIf(url === undefined)('ClickHouse server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-clickhouse',
    target: 'ClickHouse 25.8 (clickhouse/clickhouse-server:25.8)',
    kind: 'container',
  });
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

describe.skipIf(url === undefined)('ClickHouse server, own behaviour', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-clickhouse',
    target: 'ClickHouse 25.8 (clickhouse/clickhouse-server:25.8)',
    kind: 'container',
  });
  afterEach(() => {
    columnars.$testReset();
  });

  test('[columnar-t89] runs a select after comments and keeps 64-bit integers exact', async () => {
    const db = ColumnarClickhouse.create('read').configure(options).attach();
    await db.connect();
    const result = await db.execute<{ big: string }>(
      '-- the biggest UInt64\n/* as text */ SELECT toUInt64(18446744073709551615) AS big',
    );
    testMatch.same(result.rows, [{ big: '18446744073709551615' }]);
    await db.close();
  });

  test('[columnar-t90] wrong credentials stop connect with ColumnarAuthenticationError', async () => {
    const db = ColumnarClickhouse.create('auth')
      .configure({ ...options, user: options.user ?? 'default', password: 'wrong-password' })
      .attach();
    await assert.rejects(db.connect(), ColumnarAuthenticationError);
  });

  test('[columnar-t91] a statement longer than queryTimeoutMs is stopped', async () => {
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

  test('[columnar-t92] positional parameters are refused', async () => {
    const db = ColumnarClickhouse.create('positional').configure(options).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT {a:UInt8}', [1]), DeveloperError);
    await db.close();
  });

  test('[columnar-t93] a statement the client gave up on is killed on the server', async () => {
    // Only the client limits it: no max_execution_time, so the server alone would run it 30 s.
    const db = ColumnarClickhouse.create('given-up')
      .configure({ ...options, queryTimeoutMs: 0 })
      .native({ request_timeout: 1000 })
      .attach();
    await db.connect();
    const marker = `leyyo-kill-${String(Date.now())}`;
    const running = async (): Promise<number> => {
      const { rows } = await db.execute<{ total: string }>(
        `SELECT count() AS total FROM system.processes WHERE query LIKE '%${marker}%' AND query NOT LIKE '%system.processes%'`,
      );
      return Number(rows[0]?.total);
    };
    try {
      await assert.rejects(
        db.execute(
          `SELECT sleepEachRow(1) /* ${marker} */ FROM numbers(30) SETTINGS max_block_size = 1`,
        ),
        ColumnarTimeoutError,
      );
      await vi.waitFor(
        async () => {
          assert.equal(await running(), 0);
        },
        { timeout: 5000, interval: 100 },
      );
    } finally {
      await db.close();
    }
  });
});

describe('ClickHouse without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  const error = (code: string): ClickHouseError =>
    new ClickHouseError({ message: `failed (${code})`, code, type: 'SELEC' });

  test('[columnar-t94] maps the error codes of ClickHouse, whatever the type says', () => {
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

  test('[columnar-t95] socket errors of the client are ColumnarUnavailableError; its timeout is ColumnarTimeoutError', () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    assert.ok(db.mapError(refused) instanceof ColumnarUnavailableError);
    assert.ok(db.mapError(new Error('socket hang up')) instanceof ColumnarUnavailableError);
    // A request over request_timeout (queryTimeoutMs) fails that statement only (2026-11-15).
    const late = db.mapError(new Error('Timeout error.'));
    assert.ok(late instanceof ColumnarTimeoutError);
    assert.ok(!(late instanceof ColumnarUnavailableError));
  });

  test('[columnar-t96] a server that cannot be reached stops connect', async () => {
    const db = ColumnarClickhouse.create()
      .configure({ url: 'http://127.0.0.1:1', queryTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), ColumnarUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[columnar-t97] insert quotes each part of the table it gives the client', async () => {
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

describe('config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[columnar-t98] the main database reads COLUMNAR_CLICKHOUSE_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_CLICKHOUSE_URL', 'https://ch:8443');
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
      url: 'https://ch:8443',
      user: 'ada',
      password: 'secret',
      database: 'app',
      queryTimeoutMs: 5000,
    });
    testMatch.like(events.$leyyo.options(), { url: 'https://events:8443' });
    assert.equal(events.$leyyo.options().user, undefined);
  });

  test('[columnar-t99] a missing COLUMNAR_CLICKHOUSE_URL fails at bootstrap, not at attach', () => {
    vi.stubEnv('COLUMNAR_CLICKHOUSE_URL', undefined);
    const db = ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    assert.throws(() => db.$leyyo.options(), ConfigLoadError);
  });
});

describe('hooks', () => {
  afterEach(() => {
    columnars.$testReset();
    vi.restoreAllMocks();
  });

  test('[columnar-t100] a @Secret field given in options goes out as a digest, never in clear', async () => {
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
      .configure({ url: 'https://ch:8443', user: 'ada', password: 'Foobar123!!' })
      .attach();
    await db.connect();
    await db.close();
    await testTool.settle(0);
    testMatch.like(opened[0], {
      area: 'columnar',
      tech: 'clickhouse',
      given: 'options',
      fields: { url: 'https://ch:8443', user: 'ada' },
    });
    testMatch.same(opened[0]?.fields['password'], sourceHookTool.digest('Foobar123!!', key));
    assert.ok(!JSON.stringify(opened).includes('Foobar123'));
  });

  test('[columnar-t245] a config is told by its section and the origin of each key, never a value; .native(...) only by hasNative', async () => {
    const proto = ColumnarClickhouse.prototype as unknown as {
      open(): Promise<unknown>;
      shut(): Promise<void>;
    };
    vi.spyOn(proto, 'open').mockResolvedValue({});
    vi.spyOn(proto, 'shut').mockResolvedValue(undefined);
    const opened: SourceOpened[] = [];
    columnars.hook({ opened: (e) => void opened.push(e) });
    const db = ColumnarClickhouse.create()
      .configure(COLUMNAR_CLICKHOUSE_CONFIG)
      .native({ application: 'native-marker' })
      .attach();
    config.load({
      sources: [
        testTool.source({
          COLUMNAR_CLICKHOUSE_URL: 'https://config-host:8443',
          COLUMNAR_CLICKHOUSE_USER: 'config-user',
          COLUMNAR_CLICKHOUSE_PASSWORD: 'Foobar123!!',
        }),
      ],
    });
    try {
      await db.connect();
      await db.close();
      await testTool.settle(0);
    } finally {
      config.$testReset();
    }
    testMatch.like(opened[0], { given: 'config', hasNative: true });
    const info = JSON.stringify(opened[0]?.config);
    assert.ok((opened[0]?.config?.keys.length ?? 0) > 0);
    for (const value of ['config-host', 'config-user', 'Foobar123']) {
      assert.ok(!info.includes(value), value);
    }
    assert.ok(!JSON.stringify(opened).includes('native-marker'));
    assert.ok(!JSON.stringify(opened).includes('Foobar123'));
  });
});

describe('sealed fields', () => {
  test('[columnar-t101] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarClickhouseConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['database', 'insecure', 'password', 'url', 'user']);
  });
});

describe('stopping a timed-out statement', () => {
  afterEach(() => {
    columnars.$testReset();
    vi.restoreAllMocks();
  });

  /** A call of the client's parameters, as the fake got it. */
  interface Sent {
    readonly query?: string;
    readonly table?: string;
    readonly query_id?: string;
    readonly abort_signal?: AbortSignal;
  }

  /**
   * A fake client: a statement or table with `slow` in it fails as the client's own timeout does,
   * `KILL QUERY` fails with `kill` when given; every call is kept.
   */
  const fakeClient = (kill?: Error): { native: object; sent: Sent[] } => {
    const sent: Sent[] = [];
    const answer = (params: Sent): Promise<never> | undefined => {
      sent.push(params);
      if (params.query?.startsWith('KILL') === true && kill !== undefined) {
        return Promise.reject(kill);
      }
      if ((params.query ?? params.table ?? '').includes('slow')) {
        return Promise.reject(new Error('Timeout error.'));
      }
      return undefined;
    };
    const native = {
      command: (params: Sent) => answer(params) ?? Promise.resolve({ query_id: params.query_id }),
      query: (params: Sent) =>
        answer(params) ?? Promise.resolve({ json: () => Promise.resolve([]) }),
      insert: (params: Sent) => answer(params) ?? Promise.resolve({ query_id: params.query_id }),
    };
    return { native, sent };
  };

  /** The protected calls of the driver, on a fake client; errors mapped as `execute` maps them. */
  const callsOf = (db: ColumnarClickhouse, native: object) => {
    const calls = db as unknown as {
      run(n: unknown, sql: string): Promise<unknown>;
      append(n: unknown, table: string, rows: readonly Record<string, unknown>[]): Promise<void>;
    };
    const mapped = async (work: Promise<unknown>): Promise<unknown> => {
      try {
        return await work;
      } catch (e) {
        throw db.mapError(e);
      }
    };
    return {
      run: (sql: string) => mapped(calls.run(native, sql)),
      append: (table: string) => mapped(calls.append(native, table, [{ id: 1 }])),
    };
  };

  const kills = (sent: readonly Sent[]): Sent[] =>
    sent.filter((i) => i.query?.startsWith('KILL') === true);

  test('[columnar-t102] a read, a command and an insert the client gave up on are killed by their query_id; the caller keeps its timeout', async () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const { native, sent } = fakeClient();
    const { run, append } = callsOf(db, native);
    await assert.rejects(run('SELECT slow()'), ColumnarTimeoutError);
    await assert.rejects(run('OPTIMIZE TABLE slow FINAL'), ColumnarTimeoutError);
    await assert.rejects(append('slow'), ColumnarTimeoutError);
    await testTool.settle(10);
    const ids = sent.filter((i) => i.query?.startsWith('KILL') !== true).map((i) => i.query_id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
    testMatch.same(
      kills(sent).map((i) => i.query),
      ids.map((id) => `KILL QUERY WHERE query_id = '${String(id)}' ASYNC`),
    );
  });

  test('[columnar-t103] a statement that ended, or that the server stopped itself, runs no kill', async () => {
    const db = ColumnarClickhouse.create().configure({ url: 'http://localhost:8123' }).attach();
    const { native, sent } = fakeClient();
    const { run, append } = callsOf(db, native);
    await run('SELECT 1');
    await run('CREATE TABLE t (id UInt8) ENGINE = Memory');
    await append('t');
    const stopped = new ClickHouseError({ message: 'Timeout exceeded', code: '159', type: 'X' });
    const failing = {
      ...native,
      command: () => Promise.reject(stopped),
    };
    await assert.rejects(callsOf(db, failing).run('OPTIMIZE TABLE t'), ColumnarTimeoutError);
    await testTool.settle(10);
    assert.equal(kills(sent).length, 0);
    assert.equal(
      sent.every((i) => typeof i.query_id === 'string'),
      true,
    );
  });

  test('[columnar-t104] a kill that fails is logged as a warning and never reaches the caller', async () => {
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    const db = ColumnarClickhouse.create('stuck')
      .configure({ url: 'http://localhost:8123' })
      .attach();
    const refused = new Error('socket hang up');
    const { native } = fakeClient(refused);
    await assert.rejects(callsOf(db, native).run('SELECT slow()'), ColumnarTimeoutError);
    await testTool.settle(10);
    testMatch.same(warn.mock.calls, [
      [
        'A timed-out statement could not be stopped on the server',
        refused,
        { database: 'stuck', driver: 'clickhouse', queryId: testMatch.anyOf(String) },
      ],
    ]);
  });

  test('[columnar-t105] cancelTimeoutMs bounds the kill, 5 s by default; 0 sets no limit', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout');
    const given = ColumnarClickhouse.create('given')
      .configure({ url: 'http://localhost:8123', cancelTimeoutMs: 1234 })
      .attach();
    const byDefault = ColumnarClickhouse.create()
      .configure({ url: 'http://localhost:8123' })
      .attach();
    const free = ColumnarClickhouse.create('free')
      .configure({ url: 'http://localhost:8123', cancelTimeoutMs: 0 })
      .attach();
    const signals: (AbortSignal | undefined)[] = [];
    for (const db of [given, byDefault, free]) {
      const { native, sent } = fakeClient();
      await assert.rejects(callsOf(db, native).run('SELECT slow()'), ColumnarTimeoutError);
      await testTool.settle(10);
      signals.push(kills(sent)[0]?.abort_signal);
    }
    // Each statement carries its own limit too (queryTimeoutMs, 5 minutes by default), then its kill.
    testMatch.same(
      limits.mock.calls.map(([ms]) => ms),
      [300_000, 1234, 300_000, 5000, 300_000],
    );
    assert.ok(signals[0] instanceof AbortSignal);
    assert.ok(signals[1] instanceof AbortSignal);
    assert.equal(signals[2], undefined);
  });

  test('[columnar-t258] an answer the client stopped reading at its limit is ColumnarTimeoutError and killed; the same break before the limit is ColumnarUnavailableError', async () => {
    // What reading the answer fails with once the client destroyed the request (Node.js).
    const dropped = (): Error => Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    const sent: Sent[] = [];
    const native = {
      command: (params: Sent) => {
        sent.push(params);
        return Promise.resolve({ query_id: params.query_id });
      },
      query: (params: Sent) => {
        sent.push(params);
        const isSlow = params.query?.includes('slow') === true;
        return Promise.resolve({
          // The headers came in time; the rows stop at the limit, or the connection breaks at once.
          json: () =>
            new Promise((_resolve, reject) => {
              if (!isSlow) {
                reject(dropped());
                return;
              }
              params.abort_signal?.addEventListener('abort', () => {
                reject(dropped());
              });
            }),
        });
      },
    };
    const db = ColumnarClickhouse.create('reading')
      .configure({ url: 'http://localhost:8123', queryTimeoutMs: 20 })
      .attach();
    const { run } = callsOf(db, native);
    await assert.rejects(run('SELECT slow()'), (e: unknown) => {
      assert.ok(e instanceof ColumnarTimeoutError);
      assert.ok(!(e instanceof ColumnarUnavailableError));
      return true;
    });
    await testTool.settle(10);
    testMatch.same(
      kills(sent).map((i) => i.query),
      [`KILL QUERY WHERE query_id = '${String(sent[0]?.query_id)}' ASYNC`],
    );
    await assert.rejects(run('SELECT 1'), ColumnarUnavailableError);
    await testTool.settle(10);
    assert.equal(kills(sent).length, 1);
  });

  test('[columnar-t259] every statement carries the limit of the client: queryTimeoutMs, else request_timeout of .native(...), else its 30 s; none when turned off', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout');
    const setups = [
      ColumnarClickhouse.create('own').configure({
        url: 'http://localhost:8123',
        queryTimeoutMs: 1500,
      }),
      ColumnarClickhouse.create('library')
        .configure({ url: 'http://localhost:8123' })
        .native({ request_timeout: 2500 }),
      ColumnarClickhouse.create('client').configure({
        url: 'http://localhost:8123',
        queryTimeoutMs: 0,
      }),
      ColumnarClickhouse.create('off')
        .configure({ url: 'http://localhost:8123', queryTimeoutMs: 0 })
        .native({ request_timeout: 0 }),
    ];
    const signals: (AbortSignal | undefined)[] = [];
    for (const setup of setups) {
      const { native, sent } = fakeClient();
      const { run, append } = callsOf(setup.attach(), native);
      await run('SELECT 1');
      await run('CREATE TABLE t (id UInt8) ENGINE = Memory');
      await append('t');
      signals.push(...sent.map((i) => i.abort_signal));
    }
    testMatch.same(
      limits.mock.calls.map(([ms]) => ms),
      [1500, 1500, 1500, 2500, 2500, 2500, 30_000, 30_000, 30_000],
    );
    testMatch.same(
      signals.map((i) => i instanceof AbortSignal),
      [true, true, true, true, true, true, true, true, true, false, false, false],
    );
  });

  test('[columnar-t106] COLUMNAR_CLICKHOUSE_CANCEL_TIMEOUT_MS sets cancelTimeoutMs, a tuning field', () => {
    vi.stubEnv('COLUMNAR_CLICKHOUSE_URL', 'http://localhost:8123');
    vi.stubEnv('COLUMNAR_CLICKHOUSE_CANCEL_TIMEOUT_MS', '2500');
    try {
      const db = ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
      config.load({ sources: [envSource()] });
      testMatch.like(db.$leyyo.options(), { cancelTimeoutMs: 2500 });
    } finally {
      config.$testReset();
      vi.unstubAllEnvs();
    }
  });
});

describe('records on a cluster', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    columnars.$testReset();
  });

  /** A connection whose server has the records table with `engine` and knows `others` other nodes. */
  const open = async (engine: string | null, others: number): Promise<ColumnarClickhouse> => {
    const proto = ColumnarClickhouse.prototype as unknown as Record<string, () => unknown>;
    vi.spyOn(proto, 'open').mockResolvedValue({
      command: () => Promise.resolve({}),
      query: ({ query }: { query: string }) =>
        Promise.resolve({
          json: () =>
            Promise.resolve(query.includes('system.clusters') ? [{ engine, others }] : []),
        }),
    });
    vi.spyOn(proto, 'shut').mockResolvedValue(undefined);
    const db = ColumnarClickhouse.create('ops')
      .configure({ url: 'http://localhost:8123' })
      .attach();
    await db.connect();
    return db;
  };

  test('[columnar-t278] a records table that is local to its node is refused on a server of several nodes, and when the next request does not find it', async () => {
    for (const [engine, others] of [
      ['MergeTree', 2],
      [null, 0],
    ] as const) {
      const db = await open(engine, others);
      await assert.rejects(
        db.setRecordIf('lease:migrate', undefined, 'pod-a'),
        testMatch.error({ code: 'leyyo.columnar.clickhouse.records-node' }),
      );
      columnars.$testReset();
    }
  });

  test('[columnar-t279] a single node, and a table every node shares (ReplicatedMergeTree, SharedMergeTree), keep records', async () => {
    for (const [engine, others] of [
      ['MergeTree', 0],
      ['ReplicatedMergeTree', 2],
      ['SharedMergeTree', 2],
    ] as const) {
      const db = await open(engine, others);
      assert.equal(await db.getRecord('lease:migrate'), undefined);
      columnars.$testReset();
    }
  });
});
