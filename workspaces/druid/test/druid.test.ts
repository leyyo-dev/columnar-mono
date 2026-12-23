import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, provider, registry, Sealed, Logger } from '@leyyo/core';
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
import { HttpClientCanceledError } from '@leyyo/http';
import { AxiosProvider } from '@leyyo/http-axios';
import { COLUMNAR_DRUID_CONFIG, ColumnarDruid, ColumnarDruidConfig } from '@leyyo/columnar-druid';
import { vitestKit } from '@leyyo/test/vitest';
import { FakeProvider } from './fake-provider.ts';

// The server tests run against a router when COLUMNAR_DRUID_URL is set (http://host:8888), with _USER
// and _PASSWORD as the cluster needs; skipped otherwise. Druid has no CREATE TABLE, so the shared suite does not apply.
const env = testTool.envOf('COLUMNAR_DRUID');
const url = env['url'];

/** The answer of `SELECT 1`, which the fake gives when the test gave none: the header, the row. */
const SELECT_ONE = [{ EXPR$0: { type: 'LONG', sqlType: 'INTEGER' } }, { EXPR$0: 1 }];

afterEach(() => {
  columnars.$testReset();
  provider.$testClear('http-client');
});

describe.skipIf(url === undefined)('Druid server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-druid',
    target: 'Apache Druid',
    kind: 'server',
  });
  test('[columnar-t119] runs a select, refuses a wrong one and refuses insert', async () => {
    AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarDruid.create('server')
      .configure({ url: url ?? '', user: env['user'], password: env['password'] })
      .attach();
    await db.connect();
    const { rows } = await db.execute<{ total: number }>('SELECT ? + 1 AS total', [41]);
    testMatch.same(rows, [{ total: 42 }]);
    await assert.rejects(db.execute('SELEC 1'), ColumnarQueryError);
    await assert.rejects(db.execute('SELECT * FROM leyyo_missing'), ColumnarQueryError);
    await assert.rejects(db.insert('t', [{ id: 1 }]), DeveloperError);
    await db.close();
  });
});

describe('Druid without a server', () => {
  test('[columnar-t120] posts the statement, typed parameters and the context', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'https://druid:8888', context: { priority: 10 }, queryTimeoutMs: 5000 })
      .attach();
    await db.connect();
    fake.replies.push({
      status: 200,
      body: [
        { id: { type: 'LONG', sqlType: 'INTEGER' }, name: { type: 'STRING', sqlType: 'VARCHAR' } },
        { id: 1, name: 'a' },
      ],
    });
    const result = await db.execute('SELECT id, name FROM t WHERE id = ? AND f > ?', [
      1,
      0.5,
      'x',
      true,
      new Date('2026-11-07T10:00:00Z'),
    ]);
    testMatch.same(result, { rows: [{ id: 1, name: 'a' }] });
    assert.equal(fake.sent[1]?.url, 'https://druid:8888/druid/v2/sql');
    testMatch.same(fake.requestBodyOf(1), {
      query: 'SELECT id, name FROM t WHERE id = ? AND f > ?',
      resultFormat: 'object',
      header: true,
      typesHeader: true,
      sqlTypesHeader: true,
      parameters: [
        { type: 'BIGINT', value: 1 },
        { type: 'DOUBLE', value: 0.5 },
        { type: 'VARCHAR', value: 'x' },
        { type: 'BOOLEAN', value: true },
        { type: 'TIMESTAMP', value: '2026-11-07 10:00:00.000' },
      ],
      context: { priority: 10, timeout: 5000, sqlQueryId: testMatch.anyOf(String) },
    });
    assert.ok(
      !Object.keys(fake.sent[1].headers)
        .map((k) => k.toLowerCase())
        .includes('correlation-id'),
    );
  });

  test('[columnar-t121] maps the error categories of Druid, then the HTTP status', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    await db.connect();
    const cases: [number, unknown, abstract new (...args: never[]) => object][] = [
      [400, { category: 'INVALID_INPUT', errorMessage: 'Unknown table' }, ColumnarQueryError],
      [429, { category: 'CAPACITY_EXCEEDED' }, ColumnarQuotaError],
      [504, { category: 'TIMEOUT' }, ColumnarTimeoutError],
      [500, { category: 'CANCELED' }, ColumnarTimeoutError],
      [403, { category: 'FORBIDDEN' }, ColumnarAuthenticationError],
      [401, {}, ColumnarAuthenticationError],
      [503, {}, ColumnarUnavailableError],
      [500, { category: 'RUNTIME_FAILURE' }, ColumnarDatabaseError],
    ];
    for (const [status, body, cls] of cases) {
      fake.replies.push({ status, body });
      await assert.rejects(db.execute('SELECT 1'), cls, JSON.stringify(body));
    }
  });

  test('[columnar-t122] named parameters, other values and insert are refused', async () => {
    FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT 1', { a: 1 }), DeveloperError);
    await assert.rejects(db.execute('SELECT ?', [null]), DeveloperError);
    await assert.rejects(db.insert('t', [{ id: 1 }]), DeveloperError);
  });

  test('[columnar-t123] sends Basic auth when it is given; Basic auth and a token together are refused', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'https://druid:8888', basicAuth: { user: 'admin', password: 'secret' } })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    assert.equal(header, `Basic ${Buffer.from('admin:secret').toString('base64')}`);
    const both = ColumnarDruid.create('both')
      .configure({
        url: 'https://druid:8888',
        basicAuth: { user: 'a', password: 'b' },
        tokenProvider: () => 't',
      })
      .attach();
    await assert.rejects(both.connect(), DeveloperError);
  });

  test('[columnar-t124] the user and the password of the options go as Basic auth', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'https://druid:8888', user: 'ada', password: 'secret' })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    assert.equal(header, `Basic ${Buffer.from('ada:secret').toString('base64')}`);
  });

  test('[columnar-t125] BIGINT columns come as strings without losing a digit; narrower ones stay numbers', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    await db.connect();
    fake.replies.push({
      status: 200,
      raw:
        '[{"id":{"type":"LONG","sqlType":"BIGINT"},"n":{"type":"LONG","sqlType":"INTEGER"},' +
        '"f":{"type":"DOUBLE","sqlType":"DOUBLE"},"__time":{"type":"LONG","sqlType":"TIMESTAMP"}},' +
        '{"id":12345678901234567891,"n":7,"f":1.5,"__time":"2026-11-15T00:00:00.000Z"},' +
        '{"id":3,"n":null,"f":null,"__time":"2026-11-15T00:00:00.000Z"},' +
        '{"id":null,"n":1,"f":2,"__time":"2026-11-15T00:00:00.000Z"}]',
    });
    testMatch.same(await db.execute('SELECT id, n, f, __time FROM t'), {
      rows: [
        { id: '12345678901234567891', n: 7, f: 1.5, __time: '2026-11-15T00:00:00.000Z' },
        { id: '3', n: null, f: null, __time: '2026-11-15T00:00:00.000Z' },
        { id: null, n: 1, f: 2, __time: '2026-11-15T00:00:00.000Z' },
      ],
    });
    fake.replies.push({ status: 200, body: [{ id: { type: 'LONG', sqlType: 'BIGINT' } }] });
    testMatch.same(await db.execute('SELECT id FROM t WHERE 1 = 0'), { rows: [] });
  });

  test('[columnar-t126] a call over timeoutMs (the signal that limits the whole call) is ColumnarTimeoutError', () => {
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    const error = db.mapError(new HttpClientCanceledError({ url: 'https://druid:8888' }));
    assert.ok(error instanceof ColumnarTimeoutError);
    assert.ok(!(error instanceof ColumnarUnavailableError));
  });
  test('[columnar-t127] without timeoutMs a call, its body too, is limited to 5 minutes; 0 turns the limit off', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const limits = vi.spyOn(AbortSignal, 'timeout');
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    await db.connect();
    await db.execute('SELECT 1');
    assert.ok(limits.mock.calls.length > 0);
    assert.equal(
      limits.mock.calls.every(([ms]) => ms === 300_000),
      true,
    );
    assert.equal(
      fake.sent.every((r) => r.signal !== undefined),
      true,
    );
    limits.mockClear();
    const free = ColumnarDruid.create('free')
      .configure({ url: 'https://druid:8888', timeoutMs: 0 })
      .attach();
    await free.connect();
    await free.execute('SELECT 1');
    assert.equal(limits.mock.calls.length, 0);
    // @leyyo/http gives every stream a signal of its own (to end a slow error body); without a
    // limit it is never aborted by time.
    assert.equal(fake.sent.at(-1)?.signal?.aborted ?? false, false);
    limits.mockRestore();
  });

  test('[columnar-t128] a statement the client gave up on is cancelled on the server by its sqlQueryId; the caller keeps its timeout', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'https://druid:8888', timeoutMs: 50 })
      .attach();
    await db.connect();
    fake.replies.push({ status: 200, hang: true }, { status: 202, body: {} });
    await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
    await testTool.settle(10);
    const { sqlQueryId } = (fake.requestBodyOf(1) as { context: { sqlQueryId: string } }).context;
    assert.match(sqlQueryId, /^[0-9a-f-]{36}$/);
    assert.notEqual(
      sqlQueryId,
      (fake.requestBodyOf(0) as { context: { sqlQueryId: string } }).context.sqlQueryId,
    );
    assert.equal(fake.sent.length, 3);
    testMatch.like(fake.sent[2], {
      method: 'DELETE',
      url: `https://druid:8888/druid/v2/sql/${sqlQueryId}`,
    });
  });

  test('[columnar-t129] the timeout of the context is queryTimeoutMs, never longer than the client waits', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const timeoutOf = async (options: { queryTimeoutMs?: number; timeoutMs?: number }) => {
      const db = ColumnarDruid.create(`limits-${String(fake.sent.length)}`)
        .configure({ url: 'https://druid:8888', ...options })
        .attach();
      await db.connect();
      return (fake.requestBodyOf(fake.sent.length - 1) as { context: { timeout?: number } }).context
        .timeout;
    };
    assert.equal(await timeoutOf({ queryTimeoutMs: 500, timeoutMs: 2000 }), 500);
    assert.equal(await timeoutOf({ queryTimeoutMs: 5000, timeoutMs: 2000 }), 2000);
    assert.equal(await timeoutOf({ queryTimeoutMs: 600_000 }), 300_000);
    assert.equal(await timeoutOf({ queryTimeoutMs: 0, timeoutMs: 2000 }), 2000);
    assert.equal(await timeoutOf({ queryTimeoutMs: 0, timeoutMs: 0 }), 0);
    assert.equal(await timeoutOf({ queryTimeoutMs: 5000, timeoutMs: 0 }), 5000);
    // Without queryTimeoutMs the server keeps its own.
    assert.equal(await timeoutOf({ timeoutMs: 2000 }), undefined);
  });

  test('[columnar-t130] a cancel that fails is logged as a warning and never reaches the caller; a statement already gone (404) is no failure', async () => {
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarDruid.create('stuck')
      .configure({ url: 'https://druid:8888', timeoutMs: 50 })
      .attach();
    await db.connect();
    fake.replies.push({ status: 200, hang: true }, { status: 404, body: {} });
    await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
    await testTool.settle(10);
    assert.equal(warn.mock.calls.length, 0);
    fake.replies.push({ status: 200, hang: true }, { status: 500, body: {} });
    await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
    await testTool.settle(10);
    testMatch.like(warn.mock.calls, [
      [
        'A timed-out statement could not be stopped on the server',
        testMatch.anyOf(Error),
        { database: 'stuck', driver: 'druid', sqlQueryId: testMatch.anyOf(String) },
      ],
    ]);
    vi.restoreAllMocks();
  });

  test('[columnar-t131] cancelTimeoutMs bounds the cancel, 5 s by default; 0 sets no limit', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 10_000 }).attach();
    const limits = vi.spyOn(AbortSignal, 'timeout');
    for (const [name, cancelTimeoutMs] of [
      ['given', 1234],
      ['default', undefined],
      ['free', 0],
    ] as const) {
      const db = ColumnarDruid.create(name)
        .configure({ url: 'https://druid:8888', timeoutMs: 50, cancelTimeoutMs })
        .attach();
      await db.connect();
      fake.replies.push({ status: 200, hang: true }, { status: 202, body: {} });
      limits.mockClear();
      await assert.rejects(db.execute('SELECT slow()'), ColumnarTimeoutError);
      await testTool.settle(10);
      // The first is the limit of the statement (timeoutMs), the second the cancel's.
      testMatch.same(
        limits.mock.calls.map(([ms]) => ms),
        cancelTimeoutMs === 0 ? [50] : [50, cancelTimeoutMs ?? 5000],
      );
    }
    limits.mockRestore();
  });

  test('[columnar-t132] records are refused: Druid has no conditional write, so a lease cannot be taken atomically', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'https://druid:8888' }).attach();
    await db.connect();
    const sent = fake.sent.length;
    const refused = (e: unknown): boolean =>
      e instanceof DeveloperError && e.code === 'leyyo.columnar.no-compare-and-set';
    await assert.rejects(db.setRecordIf('lease:migrate', undefined, 'pod-a'), refused);
    await assert.rejects(db.getRecord('lease:migrate'), refused);
    // Refused before a statement reaches the server.
    assert.equal(fake.sent.length, sent);
  });
});

describe('config', () => {
  afterEach(() => {
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[columnar-t133] the main connection reads COLUMNAR_DRUID_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_DRUID_URL', 'https://druid-router:8888');
    vi.stubEnv('COLUMNAR_DRUID_TIMEOUT_MS', '2000');
    vi.stubEnv('COLUMNAR_DRUID_QUERY_TIMEOUT_MS', '30000');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_URL', 'https://events:8888');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_USER', 'ada');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_PASSWORD', 'secret');
    const main = ColumnarDruid.create().configure(COLUMNAR_DRUID_CONFIG).attach();
    const events = ColumnarDruid.create('events').configure(COLUMNAR_DRUID_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      url: 'https://druid-router:8888',
      timeoutMs: 2000,
      queryTimeoutMs: 30000,
    });
    testMatch.like(events.$leyyo.options(), {
      url: 'https://events:8888',
      user: 'ada',
      password: 'secret',
    });
  });

  test('[columnar-t134] COLUMNAR_DRUID_CANCEL_TIMEOUT_MS sets cancelTimeoutMs, a tuning field', () => {
    vi.stubEnv('COLUMNAR_DRUID_URL', 'https://druid-router:8888');
    vi.stubEnv('COLUMNAR_DRUID_CANCEL_TIMEOUT_MS', '2500');
    const db = ColumnarDruid.create().configure(COLUMNAR_DRUID_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), { cancelTimeoutMs: 2500 });
  });
});

describe('sealed fields', () => {
  test('[columnar-t135] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarDruidConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['insecure', 'password', 'url', 'user']);
  });
});
