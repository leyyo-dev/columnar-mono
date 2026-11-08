import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource, provider, type ProviderFactory } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import {
  HttpClientProvider,
  HttpClientSetup,
  type HttpClientReply,
  type HttpClientRequest,
  type HttpClientSetupOptions,
} from '@leyyo/http';
import { AxiosProvider } from '@leyyo/http-axios';
import { COLUMNAR_DRUID_CONFIG, ColumnarDruid } from '@leyyo/columnar-druid';

// The server tests run against a router when COLUMNAR_DRUID_URL is set (http://host:8888), with _USER
// and _PASSWORD as the cluster needs; skipped otherwise. Druid has no CREATE TABLE, so the shared suite does not apply.
const url = process.env['COLUMNAR_DRUID_URL'];
const env = (key: string): string | undefined => process.env[`COLUMNAR_DRUID_${key}`];

/** Answers what the test gives it, and keeps the requests. */
class FakeProvider extends HttpClientProvider<undefined> {
  readonly native = undefined;
  readonly sent: HttpClientRequest[] = [];
  readonly replies: { status: number; body: unknown }[] = [];

  static create(): HttpClientSetup<FakeProvider> {
    const factory: ProviderFactory<FakeProvider, HttpClientSetupOptions> = (o, n) =>
      new FakeProvider(n, o);
    return new HttpClientSetup(undefined, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<HttpClientSetupOptions>) {
    super('fake', name, options.client);
  }

  send(request: HttpClientRequest): Promise<HttpClientReply> {
    this.sent.push(request);
    const reply = this.replies.shift() ?? { status: 200, body: [{ EXPR$0: 1 }] };
    return Promise.resolve({
      status: reply.status,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(reply.body)),
    });
  }

  /** The JSON body of a request that was sent. */
  bodyOf(index: number): unknown {
    const body = this.sent[index]?.body;
    return body === undefined ? undefined : JSON.parse(new TextDecoder().decode(body));
  }
}

afterEach(() => {
  columnars.$testReset();
  provider.$testClear('http-client');
});

describe.skipIf(url === undefined)('[2.1] Druid server', () => {
  it('[2.1.1] runs a select, refuses a wrong one and refuses insert', async () => {
    AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarDruid.create('server')
      .configure({ url: url ?? '', user: env('USER'), password: env('PASSWORD') })
      .attach();
    await db.connect();
    const { rows } = await db.execute<{ total: number }>('SELECT ? + 1 AS total', [41]);
    expect(rows).toEqual([{ total: 42 }]);
    await expect(db.execute('SELEC 1')).rejects.toThrow(ColumnarQueryError);
    await expect(db.execute('SELECT * FROM leyyo_missing')).rejects.toThrow(ColumnarQueryError);
    await expect(db.insert('t', [{ id: 1 }])).rejects.toThrow(DeveloperError);
    await db.close();
  });
});

describe('[3.1] Druid without a server', () => {
  it('[3.1.1] posts the statement, typed parameters and the context', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'http://druid:8888', context: { priority: 10 }, queryTimeoutMs: 5000 })
      .attach();
    await db.connect();
    fake.replies.push({ status: 200, body: [{ id: 1, name: 'a' }] });
    const result = await db.execute('SELECT id, name FROM t WHERE id = ? AND f > ?', [
      1,
      0.5,
      'x',
      true,
      new Date('2026-11-07T10:00:00Z'),
    ]);
    expect(result).toEqual({ rows: [{ id: 1, name: 'a' }] });
    expect(fake.sent[1]?.url).toBe('http://druid:8888/druid/v2/sql');
    expect(fake.bodyOf(1)).toEqual({
      query: 'SELECT id, name FROM t WHERE id = ? AND f > ?',
      resultFormat: 'object',
      parameters: [
        { type: 'BIGINT', value: 1 },
        { type: 'DOUBLE', value: 0.5 },
        { type: 'VARCHAR', value: 'x' },
        { type: 'BOOLEAN', value: true },
        { type: 'TIMESTAMP', value: '2026-11-07 10:00:00.000' },
      ],
      context: { priority: 10, timeout: 5000 },
    });
    expect(Object.keys(fake.sent[1]?.headers ?? {}).map((k) => k.toLowerCase())).not.toContain(
      'correlation-id',
    );
  });

  it('[3.1.2] maps the error categories of Druid, then the HTTP status', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'http://druid:8888' }).attach();
    await db.connect();
    const cases: [number, unknown, unknown][] = [
      [400, { category: 'INVALID_INPUT', errorMessage: 'Unknown table' }, ColumnarQueryError],
      [429, { category: 'CAPACITY_EXCEEDED' }, ColumnarQuotaError],
      [504, { category: 'TIMEOUT' }, ColumnarUnavailableError],
      [500, { category: 'CANCELED' }, ColumnarUnavailableError],
      [403, { category: 'FORBIDDEN' }, ColumnarAuthenticationError],
      [401, {}, ColumnarAuthenticationError],
      [503, {}, ColumnarUnavailableError],
      [500, { category: 'RUNTIME_FAILURE' }, ColumnarDatabaseError],
    ];
    for (const [status, body, cls] of cases) {
      fake.replies.push({ status, body });
      await expect(db.execute('SELECT 1'), JSON.stringify(body)).rejects.toThrow(cls);
    }
  });

  it('[3.1.3] named parameters, other values and insert are refused', async () => {
    FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create().configure({ url: 'http://druid:8888' }).attach();
    await db.connect();
    await expect(db.execute('SELECT 1', { a: 1 })).rejects.toThrow(DeveloperError);
    await expect(db.execute('SELECT ?', [null])).rejects.toThrow(DeveloperError);
    await expect(db.insert('t', [{ id: 1 }])).rejects.toThrow(DeveloperError);
  });

  it('[3.1.4] sends Basic auth when it is given; Basic auth and a token together are refused', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'http://druid:8888', basicAuth: { user: 'admin', password: 'secret' } })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    expect(header).toBe(`Basic ${Buffer.from('admin:secret').toString('base64')}`);
    const both = ColumnarDruid.create('both')
      .configure({
        url: 'http://druid:8888',
        basicAuth: { user: 'a', password: 'b' },
        tokenProvider: () => 't',
      })
      .attach();
    await expect(both.connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.1.5] the user and the password of the options go as Basic auth', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarDruid.create()
      .configure({ url: 'http://druid:8888', user: 'ada', password: 'secret' })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    expect(header).toBe(`Basic ${Buffer.from('ada:secret').toString('base64')}`);
  });
});

describe('[4.1] config', () => {
  afterEach(() => {
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[4.1.1] the main connection reads COLUMNAR_DRUID_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_DRUID_URL', 'http://druid-router:8888');
    vi.stubEnv('COLUMNAR_DRUID_TIMEOUT_MS', '2000');
    vi.stubEnv('COLUMNAR_DRUID_QUERY_TIMEOUT_MS', '30000');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_URL', 'http://events:8888');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_USER', 'ada');
    vi.stubEnv('COLUMNAR_DRUID_EVENTS_PASSWORD', 'secret');
    const main = ColumnarDruid.create().configure(COLUMNAR_DRUID_CONFIG).attach();
    const events = ColumnarDruid.create('events').configure(COLUMNAR_DRUID_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      url: 'http://druid-router:8888',
      timeoutMs: 2000,
      queryTimeoutMs: 30000,
    });
    expect(events.$leyyo.options()).toMatchObject({
      url: 'http://events:8888',
      user: 'ada',
      password: 'secret',
    });
  });
});
