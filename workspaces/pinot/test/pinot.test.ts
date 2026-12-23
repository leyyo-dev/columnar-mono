import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, provider, registry, Sealed } from '@leyyo/core';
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
import { COLUMNAR_PINOT_CONFIG, ColumnarPinot, ColumnarPinotConfig } from '@leyyo/columnar-pinot';
import { vitestKit } from '@leyyo/test/vitest';
import { FakeProvider } from '../../druid/test/fake-provider.ts';

// The server tests run against a broker when COLUMNAR_PINOT_URL is set (http://host:8099), with _USER
// and _PASSWORD as the cluster needs; skipped otherwise. Pinot has no CREATE TABLE, so the shared suite does not apply.
const env = testTool.envOf('COLUMNAR_PINOT');
const url = env['url'];

/** The answer of `SELECT 1`, which the fake gives when the test gave none. */
const SELECT_ONE = { resultTable: { dataSchema: { columnNames: ['1'] }, rows: [[1]] } };

afterEach(() => {
  columnars.$testReset();
  provider.$testClear('http-client');
});

describe.skipIf(url === undefined)('Pinot server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/columnar-pinot',
    target: 'Apache Pinot (apachepinot/pinot:latest)',
    kind: 'container',
  });
  test('[columnar-t157] runs a select, refuses a wrong one, parameters and insert', async () => {
    AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarPinot.create('server')
      .configure({ url: url ?? '', user: env['user'], password: env['password'] })
      .attach();
    await db.connect();
    await db.ping();
    await assert.rejects(db.execute('SELEC 1'), ColumnarQueryError);
    await assert.rejects(db.execute('SELECT * FROM leyyo_missing'), ColumnarQueryError);
    await assert.rejects(db.execute('SELECT 1', [1]), DeveloperError);
    await assert.rejects(db.insert('t', [{ id: 1 }]), DeveloperError);
    await db.close();
  });
});

describe('Pinot without a server', () => {
  test('[columnar-t158] posts the statement and the query options; turns the table into rows', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({
        url: 'https://pinot:8099',
        queryOptions: { useMultistageEngine: true },
        queryTimeoutMs: 5000,
      })
      .attach();
    await db.connect();
    fake.replies.push({
      status: 200,
      body: {
        resultTable: {
          dataSchema: { columnNames: ['id', 'name'] },
          rows: [
            [1, 'a'],
            [2, 'b'],
          ],
        },
        exceptions: [],
      },
    });
    const result = await db.execute('SELECT id, name FROM t');
    testMatch.same(result, {
      rows: [
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
      ],
    });
    assert.equal(fake.sent[1]?.url, 'https://pinot:8099/query/sql');
    testMatch.same(fake.requestBodyOf(1), {
      sql: 'SELECT id, name FROM t',
      queryOptions: 'useMultistageEngine=true;timeoutMs=5000',
    });
  });

  test('[columnar-t159] maps the exceptions of an answer by code, then the HTTP status', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
    await db.connect();
    const failed = (errorCode: number): { status: number; body: unknown } => ({
      status: 200,
      body: { exceptions: [{ errorCode, message: 'failed' }] },
    });
    const cases: [{ status: number; body: unknown }, abstract new (...args: never[]) => object][] =
      [
        [failed(150), ColumnarQueryError],
        [failed(190), ColumnarQueryError],
        [failed(710), ColumnarQueryError],
        [failed(180), ColumnarAuthenticationError],
        [failed(429), ColumnarQuotaError],
        [failed(250), ColumnarTimeoutError],
        [failed(410), ColumnarQueryError],
        [failed(200), ColumnarDatabaseError],
        [{ status: 403, body: {} }, ColumnarAuthenticationError],
        [{ status: 503, body: {} }, ColumnarUnavailableError],
      ];
    for (const [reply, cls] of cases) {
      fake.replies.push(reply);
      const error = await testTool.rejectionOf(db.execute('SELECT 1'));
      assert.ok(error instanceof cls, JSON.stringify(reply));
      testMatch.like((error as ColumnarDatabaseError).params, { op: 'execute' });
    }
  });

  test('[columnar-t160] parameters and insert are refused', async () => {
    FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT 1', [1]), DeveloperError);
    await assert.rejects(db.insert('t', [{ id: 1 }]), DeveloperError);
  });

  test('[columnar-t161] sends Basic auth when it is given; Basic auth and a token together are refused', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({ url: 'https://pinot:8099', basicAuth: { user: 'admin', password: 'secret' } })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    assert.equal(header, `Basic ${Buffer.from('admin:secret').toString('base64')}`);
    const both = ColumnarPinot.create('both')
      .configure({
        url: 'https://pinot:8099',
        basicAuth: { user: 'a', password: 'b' },
        tokenProvider: () => 't',
      })
      .attach();
    await assert.rejects(both.connect(), DeveloperError);
  });

  test('[columnar-t162] the user and the password of the options go as Basic auth', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({ url: 'https://pinot:8099', user: 'ada', password: 'secret' })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    assert.equal(header, `Basic ${Buffer.from('ada:secret').toString('base64')}`);
  });

  test('[columnar-t163] LONG columns come as strings without losing a digit; narrower ones stay numbers', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
    await db.connect();
    fake.replies.push({
      status: 200,
      raw:
        '{"resultTable":{"dataSchema":{"columnNames":["id","n","f","ids","name"],' +
        '"columnDataTypes":["LONG","INT","DOUBLE","LONG_ARRAY","STRING"]},' +
        '"rows":[[12345678901234567891,7,1.5,[9007199254740993,2],"a"],[3,null,2,[],"b"]]},' +
        '"exceptions":[]}',
    });
    testMatch.same(await db.execute('SELECT id, n, f, ids, name FROM t'), {
      rows: [
        { id: '12345678901234567891', n: 7, f: 1.5, ids: ['9007199254740993', '2'], name: 'a' },
        { id: '3', n: null, f: 2, ids: [], name: 'b' },
      ],
    });
  });

  test('[columnar-t164] a call over timeoutMs (the signal that limits the whole call) is ColumnarTimeoutError', () => {
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
    const error = db.mapError(new HttpClientCanceledError({ url: 'https://pinot:8099' }));
    assert.ok(error instanceof ColumnarTimeoutError);
    assert.ok(!(error instanceof ColumnarUnavailableError));
  });
  test('[columnar-t165] without timeoutMs a call, its body too, is limited to 5 minutes; 0 turns the limit off', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const limits = vi.spyOn(AbortSignal, 'timeout');
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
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
    const free = ColumnarPinot.create('free')
      .configure({ url: 'https://pinot:8099', timeoutMs: 0 })
      .attach();
    await free.connect();
    await free.execute('SELECT 1');
    assert.equal(limits.mock.calls.length, 0);
    // @leyyo/http gives every stream a signal of its own (to end a slow error body); without a
    // limit it is never aborted by time.
    assert.equal(fake.sent.at(-1)?.signal?.aborted ?? false, false);
    limits.mockRestore();
  });

  test('[columnar-t166] the timeoutMs query option is queryTimeoutMs, never longer than the client waits', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const optionsOf = async (options: { queryTimeoutMs?: number; timeoutMs?: number }) => {
      const db = ColumnarPinot.create(`limits-${String(fake.sent.length)}`)
        .configure({ url: 'https://pinot:8099', ...options })
        .attach();
      await db.connect();
      return (fake.requestBodyOf(fake.sent.length - 1) as { queryOptions?: string }).queryOptions;
    };
    assert.equal(await optionsOf({ queryTimeoutMs: 500, timeoutMs: 2000 }), 'timeoutMs=500');
    assert.equal(await optionsOf({ queryTimeoutMs: 5000, timeoutMs: 2000 }), 'timeoutMs=2000');
    assert.equal(await optionsOf({ queryTimeoutMs: 600_000 }), 'timeoutMs=300000');
    assert.equal(await optionsOf({ queryTimeoutMs: 0, timeoutMs: 2000 }), 'timeoutMs=2000');
    assert.equal(await optionsOf({ queryTimeoutMs: 5000, timeoutMs: 0 }), 'timeoutMs=5000');
    // Without a limit on either side, or without queryTimeoutMs, the broker keeps its own.
    assert.equal(await optionsOf({ queryTimeoutMs: 0, timeoutMs: 0 }), undefined);
    assert.equal(await optionsOf({ timeoutMs: 2000 }), undefined);
  });

  test('[columnar-t167] records are refused: Pinot has no conditional write, so a lease cannot be taken atomically', async () => {
    const fake = FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'https://pinot:8099' }).attach();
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

  test('[columnar-t168] the main connection reads COLUMNAR_PINOT_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_PINOT_URL', 'https://pinot-broker:8099');
    vi.stubEnv('COLUMNAR_PINOT_TIMEOUT_MS', '2000');
    vi.stubEnv('COLUMNAR_PINOT_QUERY_TIMEOUT_MS', '30000');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_URL', 'https://events:8099');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_USER', 'ada');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_PASSWORD', 'secret');
    const main = ColumnarPinot.create().configure(COLUMNAR_PINOT_CONFIG).attach();
    const events = ColumnarPinot.create('events').configure(COLUMNAR_PINOT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      url: 'https://pinot-broker:8099',
      timeoutMs: 2000,
      queryTimeoutMs: 30000,
    });
    testMatch.like(events.$leyyo.options(), {
      url: 'https://events:8099',
      user: 'ada',
      password: 'secret',
    });
  });
});

describe('sealed fields', () => {
  test('[columnar-t169] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarPinotConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['insecure', 'password', 'url', 'user']);
  });
});
