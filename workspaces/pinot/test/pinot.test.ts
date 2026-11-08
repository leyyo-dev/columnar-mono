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
import { COLUMNAR_PINOT_CONFIG, ColumnarPinot } from '@leyyo/columnar-pinot';

// The server tests run against a broker when COLUMNAR_PINOT_URL is set (http://host:8099), with _USER
// and _PASSWORD as the cluster needs; skipped otherwise. Pinot has no CREATE TABLE, so the shared suite does not apply.
const url = process.env['COLUMNAR_PINOT_URL'];
const env = (key: string): string | undefined => process.env[`COLUMNAR_PINOT_${key}`];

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
    const reply = this.replies.shift() ?? {
      status: 200,
      body: { resultTable: { dataSchema: { columnNames: ['1'] }, rows: [[1]] } },
    };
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

describe.skipIf(url === undefined)('[2.1] Pinot server', () => {
  it('[2.1.1] runs a select, refuses a wrong one, parameters and insert', async () => {
    AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();
    const db = ColumnarPinot.create('server')
      .configure({ url: url ?? '', user: env('USER'), password: env('PASSWORD') })
      .attach();
    await db.connect();
    await db.ping();
    await expect(db.execute('SELEC 1')).rejects.toThrow(ColumnarQueryError);
    await expect(db.execute('SELECT * FROM leyyo_missing')).rejects.toThrow(ColumnarQueryError);
    await expect(db.execute('SELECT 1', [1])).rejects.toThrow(DeveloperError);
    await expect(db.insert('t', [{ id: 1 }])).rejects.toThrow(DeveloperError);
    await db.close();
  });
});

describe('[3.1] Pinot without a server', () => {
  it('[3.1.1] posts the statement and the query options; turns the table into rows', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({
        url: 'http://pinot:8099',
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
    expect(result).toEqual({
      rows: [
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
      ],
    });
    expect(fake.sent[1]?.url).toBe('http://pinot:8099/query/sql');
    expect(fake.bodyOf(1)).toEqual({
      sql: 'SELECT id, name FROM t',
      queryOptions: 'useMultistageEngine=true;timeoutMs=5000',
    });
  });

  it('[3.1.2] maps the exceptions of an answer by code, then the HTTP status', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'http://pinot:8099' }).attach();
    await db.connect();
    const failed = (errorCode: number): { status: number; body: unknown } => ({
      status: 200,
      body: { exceptions: [{ errorCode, message: 'failed' }] },
    });
    const cases: [{ status: number; body: unknown }, unknown][] = [
      [failed(150), ColumnarQueryError],
      [failed(190), ColumnarQueryError],
      [failed(710), ColumnarQueryError],
      [failed(180), ColumnarAuthenticationError],
      [failed(429), ColumnarQuotaError],
      [failed(250), ColumnarUnavailableError],
      [failed(200), ColumnarDatabaseError],
      [{ status: 403, body: {} }, ColumnarAuthenticationError],
      [{ status: 503, body: {} }, ColumnarUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      fake.replies.push(reply);
      const error = await db.execute('SELECT 1').then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, JSON.stringify(reply)).toBeInstanceOf(cls);
      expect((error as ColumnarDatabaseError).params).toMatchObject({ op: 'execute' });
    }
  });

  it('[3.1.3] parameters and insert are refused', async () => {
    FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create().configure({ url: 'http://pinot:8099' }).attach();
    await db.connect();
    await expect(db.execute('SELECT 1', [1])).rejects.toThrow(DeveloperError);
    await expect(db.insert('t', [{ id: 1 }])).rejects.toThrow(DeveloperError);
  });

  it('[3.1.4] sends Basic auth when it is given; Basic auth and a token together are refused', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({ url: 'http://pinot:8099', basicAuth: { user: 'admin', password: 'secret' } })
      .attach();
    await db.connect();
    const header = Object.entries(fake.sent[0]?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'authorization',
    )?.[1];
    expect(header).toBe(`Basic ${Buffer.from('admin:secret').toString('base64')}`);
    const both = ColumnarPinot.create('both')
      .configure({
        url: 'http://pinot:8099',
        basicAuth: { user: 'a', password: 'b' },
        tokenProvider: () => 't',
      })
      .attach();
    await expect(both.connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.1.5] the user and the password of the options go as Basic auth', async () => {
    const fake = FakeProvider.create().client({ timeoutMs: 1000 }).attach();
    const db = ColumnarPinot.create()
      .configure({ url: 'http://pinot:8099', user: 'ada', password: 'secret' })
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

  it('[4.1.1] the main connection reads COLUMNAR_PINOT_*, another name its own keys', () => {
    vi.stubEnv('COLUMNAR_PINOT_URL', 'http://pinot-broker:8099');
    vi.stubEnv('COLUMNAR_PINOT_TIMEOUT_MS', '2000');
    vi.stubEnv('COLUMNAR_PINOT_QUERY_TIMEOUT_MS', '30000');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_URL', 'http://events:8099');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_USER', 'ada');
    vi.stubEnv('COLUMNAR_PINOT_EVENTS_PASSWORD', 'secret');
    const main = ColumnarPinot.create().configure(COLUMNAR_PINOT_CONFIG).attach();
    const events = ColumnarPinot.create('events').configure(COLUMNAR_PINOT_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      url: 'http://pinot-broker:8099',
      timeoutMs: 2000,
      queryTimeoutMs: 30000,
    });
    expect(events.$leyyo.options()).toMatchObject({
      url: 'http://events:8099',
      user: 'ada',
      password: 'secret',
    });
  });
});
