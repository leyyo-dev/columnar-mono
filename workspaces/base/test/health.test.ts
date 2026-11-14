import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { config, connections } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  ColumnarAuthenticationError,
  ColumnarHost,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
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
  it('[5.1.2] ping fails on a closed connection', async () => {
    const db = FakeDatabase.create('closed').configure({}).attach();
    await expect(db.ping()).rejects.toThrow(ColumnarUnavailableError);
  });
  it('[5.1.6] refused credentials, a timeout or a limit fail that statement only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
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
