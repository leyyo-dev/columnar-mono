import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';

/** Whether `@databricks/sql` was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// The real library, telling when it is loaded.
vi.mock('@databricks/sql', async (original) => {
  library.isLoaded = true;
  return await original();
});

afterEach(async () => {
  await Promise.allSettled(columnars.list().map((d) => d.close()));
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('a Databricks connection opened on its first call', () => {
  test('[columnar-t248] the main entry, an attached connection and the start load no @databricks/sql; the /sdk entry does', async () => {
    const { ColumnarDatabricks } = await import('@leyyo/columnar-databricks');
    assert.equal(library.isLoaded, false);
    config.load({ sources: [testTool.source()] });
    const db = ColumnarDatabricks.create().configure({ host: 'x', path: '/p' }).attach();
    const host = new ColumnarHost();
    await host.connect();
    try {
      assert.equal(db.$leyyo.isEager(), false);
      assert.equal(db.isConnected, false);
      assert.equal(library.isLoaded, false);
    } finally {
      await host.close();
    }
    await import('@leyyo/columnar-databricks/sdk');
    assert.equal(library.isLoaded, true);
  });
});
