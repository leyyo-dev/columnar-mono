import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';

/** How often snowflake-sdk was loaded and configured; its connections refuse every connect. */
const library = vi.hoisted(() => ({ loads: 0, configures: 0, connects: 0 }));

vi.mock('snowflake-sdk', async (original) => {
  library.loads += 1;
  const sdk = await original<{ default: object }>();
  return {
    ...sdk,
    default: {
      ...sdk.default,
      configure: (): void => {
        library.configures += 1;
      },
      createConnection: () => ({
        connect: (done: (e: unknown) => void): void => {
          library.connects += 1;
          done(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        },
        destroy: (done: (e: unknown) => void): void => {
          done(undefined);
        },
      }),
    },
  };
});

afterEach(async () => {
  await Promise.allSettled(columnars.list().map((d) => d.close()));
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('a Snowflake connection opened on its first call', () => {
  test('[columnar-t250] the main entry and the start load no snowflake-sdk; the first calls load and configure it once per process', async () => {
    const { ColumnarSnowflake } = await import('@leyyo/columnar-snowflake');
    config.load({ sources: [testTool.source()] });
    const first = ColumnarSnowflake.create().configure({ account: 'acme' }).attach();
    const second = ColumnarSnowflake.create('reports').configure({ account: 'acme' }).attach();
    const host = new ColumnarHost();
    await host.connect();
    try {
      assert.equal(first.isConnected, false);
      assert.equal(library.loads, 0);
      // Concurrent first calls of two connections, then one more: one load, one configure.
      const failures = await Promise.allSettled([first.ping(), second.ping()]);
      testMatch.same(
        failures.map((f) => f.status),
        ['rejected', 'rejected'],
      );
      await assert.rejects(first.ping());
      assert.equal(library.connects, 3);
      assert.equal(library.loads, 1);
      assert.equal(library.configures, 1);
    } finally {
      await host.close();
    }
  });
});
