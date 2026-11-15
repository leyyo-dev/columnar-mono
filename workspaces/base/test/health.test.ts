import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
  test('[5.1.2] ping fails on a closed connection', async () => {
    const db = FakeDatabase.create('closed').configure({}).attach();
    await assert.rejects(db.ping(), ColumnarUnavailableError);
  });
  test('[5.1.6] refused credentials, a timeout or a limit fail that statement only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeDatabase.create('cache').configure({}).optional().attach();
    const host = new ColumnarHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [
      FakeLibraryError,
      abstract new (...args: never[]) => object,
      number | undefined,
    ][] = [
      [fakeLibraryError('auth', 'permission denied'), ColumnarAuthenticationError, undefined],
      [fakeLibraryError('timeout', 'statement timed out'), ColumnarTimeoutError, 504],
      [fakeLibraryError('quota', 'too many queries'), ColumnarQuotaError, 429],
    ];
    for (const [error, cls, status] of cases) {
      cache.native.next = error;
      const failure = await cache.execute('SELECT 1').catch((e: unknown) => e);
      assert.ok(failure instanceof cls, error.message);
      assert.ok(!(failure instanceof ColumnarUnavailableError), error.message);
      assert.equal((failure as ColumnarTimeoutError).params['$status'], status, error.message);
      assert.equal(connections.find('columnar', 'cache')?.isUp, true, error.message);
    }
    await cache.execute('SELECT 1');
  });
});
