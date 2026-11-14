import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { config, connections, Injectable } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  ColumnarAuthenticationError,
  ColumnarHost,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
  InjectColumnar,
  type ColumnarBase,
} from '@leyyo/columnar';
import { FakeDatabase, fakeLibraryError, type FakeLibraryError } from './fake.ts';

afterEach(() => {
  vi.useRealTimers();
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  health.$testReset();
});

describe('[5.1] health checks', () => {
  it('[5.1.1] every connection gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeDatabase.create('main').configure({}).attach();
    const host = new ColumnarHost();
    await host.connect();
    expect((await health.check()).components['columnar-main']).toMatchObject({
      status: 'UP',
      critical: false,
    });
    expect(main.native.calls).toContainEqual({ sql: 'SELECT 1' });
    await main.close();
    await host.close();
  });

  it('[5.1.2] ping fails on a closed connection', async () => {
    const db = FakeDatabase.create('closed').configure({}).attach();
    await expect(db.ping()).rejects.toThrow(ColumnarUnavailableError);
  });
  it('[5.1.3] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const reports = FakeDatabase.create('reports').configure({}).optional().attach();
    reports.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new ColumnarHost();
    await host.connect();
    expect((await health.check()).components['columnar-reports']).toMatchObject({
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await expect(reports.execute('SELECT 1')).rejects.toBeInstanceOf(ColumnarUnavailableError);
    reports.failOpen = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(connections.find('columnar', 'reports')?.isUp).toBe(true);
    await reports.execute('SELECT 1');
    await host.close();
  });

  it('[5.1.4] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeDatabase.create('main').configure({}).attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    await expect(new ColumnarHost().connect()).rejects.toBeInstanceOf(ColumnarUnavailableError);
  });

  it('[5.1.5] the classes that inject a connection are its users', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    FakeDatabase.create('events').configure({}).attach();
    @Injectable()
    class EventRepo {
      @InjectColumnar('events') accessor db!: ColumnarBase;
    }
    const host = new ColumnarHost();
    await host.connect();
    expect(new EventRepo().db.name).toBe('events');
    expect((await health.check()).components['columnar-events']).toMatchObject({
      required: true,
      usedBy: ['EventRepo'],
    });
    await host.close();
  });

  it('[5.1.6] refused credentials, a timeout or a limit fail that statement only; the connection stays up', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeDatabase.create('cache').configure({}).optional().attach();
    const host = new ColumnarHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [FakeLibraryError, unknown, number | undefined][] = [
      [fakeLibraryError('auth', 'permission denied'), ColumnarAuthenticationError, undefined],
      [fakeLibraryError('timeout', 'statement timed out'), ColumnarTimeoutError, 504],
      [fakeLibraryError('quota', 'too many queries'), ColumnarQuotaError, 504],
    ];
    for (const [error, cls, status] of cases) {
      cache.native.next = error;
      const failure = await cache.execute('SELECT 1').catch((e: unknown) => e);
      expect(failure, error.message).toBeInstanceOf(cls);
      expect(failure, error.message).not.toBeInstanceOf(ColumnarUnavailableError);
      expect((failure as ColumnarTimeoutError).params['$status'], error.message).toBe(status);
      expect(connections.find('columnar', 'cache')?.isUp, error.message).toBe(true);
    }
    await cache.execute('SELECT 1');
  });
});
