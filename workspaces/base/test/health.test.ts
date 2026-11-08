import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import { ColumnarHost, ColumnarUnavailableError, columnars } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(() => {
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
});
