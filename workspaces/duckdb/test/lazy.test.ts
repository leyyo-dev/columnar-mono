import { afterEach, describe, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';

/** Whether `@duckdb/node-api` was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// The real library, telling when it is loaded.
vi.mock('@duckdb/node-api', async (original) => {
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

describe('a DuckDB connection opened on its first call', () => {
  test('[columnar-t225] the main entry and the start load no library for a file, the first call does; a database in memory opens at start unless eager: false; COLUMNAR_DUCKDB_EAGER opens a file at start; a missing key still stops the start; duckdb comes from /sdk', async () => {
    const { COLUMNAR_DUCKDB_CONFIG, ColumnarDuckdb } = await import('@leyyo/columnar-duckdb');
    assert.equal(library.isLoaded, false);
    const folder = mkdtempSync(join(tmpdir(), 'columnar-duckdb-lazy-'));
    try {
      config.load({ sources: [testTool.source()] });
      const file = ColumnarDuckdb.create('file')
        .configure({ file: join(folder, 'sales.duckdb') })
        .attach();
      const quiet = ColumnarDuckdb.create('quiet')
        .configure({ file: ':memory:', eager: false })
        .attach();
      const host = new ColumnarHost();
      await host.connect();
      assert.equal(file.direction, 'outbound');
      assert.equal(file.$leyyo.isEager(), false);
      assert.equal(quiet.$leyyo.isEager(), false);
      assert.equal(library.isLoaded, false);
      assert.equal(file.isConnected, false);
      assert.equal(quiet.isConnected, false);
      assert.equal(connections.find('columnar', 'file')?.isIdle, true);
      testMatch.same((await file.execute<{ one: number }>('SELECT 1 AS one')).rows, [{ one: 1 }]);
      assert.equal(library.isLoaded, true);
      assert.equal(file.isConnected, true);
      await quiet.ping();
      assert.equal(quiet.isConnected, true);
      await host.close();
      connections.$testReset();
      columnars.$testReset();
      config.$testReset();
      config.load({
        sources: [
          testTool.source({
            COLUMNAR_DUCKDB_FILE: join(folder, 'events.duckdb'),
            COLUMNAR_DUCKDB_EAGER: 'true',
          }),
        ],
      });
      const eager = ColumnarDuckdb.create().configure(COLUMNAR_DUCKDB_CONFIG).attach();
      const memory = ColumnarDuckdb.create('memory').configure({ file: ':memory:' }).attach();
      const again = new ColumnarHost();
      await again.connect();
      assert.equal(eager.$leyyo.isEager(), true);
      assert.equal(eager.isConnected, true);
      assert.equal(memory.$leyyo.isEager(), true);
      assert.equal(memory.isConnected, true);
      assert.notEqual(memory.native, undefined);
      await again.close();
      connections.$testReset();
      columnars.$testReset();
      config.$testReset();
      // The config is read at start, also for a connection that opens later: a missing key stops it.
      config.load({ sources: [testTool.source()] });
      const wrong = ColumnarDuckdb.create().configure(COLUMNAR_DUCKDB_CONFIG).attach();
      const failure = await testTool.rejectionOf(new ColumnarHost().connect());
      assert.ok(failure instanceof ConfigLoadError);
      assert.equal(wrong.isConnected, false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    const sdk = await import('@leyyo/columnar-duckdb/sdk');
    assert.equal(typeof sdk.duckdb.DuckDBInstance.create, 'function');
  });
});
