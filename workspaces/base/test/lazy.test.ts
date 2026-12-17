import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('a connection opened on its first call', () => {
  test('[columnar-t224] eager and COLUMNAR_EAGER decide what opens at start; the area key wins both ways', async () => {
    config.load({ sources: [testTool.source()] });
    const eager = FakeDatabase.create('eager').configure({ eager: true }).attach();
    const lazy = FakeDatabase.create('lazy').configure({}).attach();
    const host = new ColumnarHost();
    await host.connect();
    assert.equal(eager.isConnected, true);
    assert.notEqual(eager.native, undefined);
    assert.equal(lazy.isConnected, false);
    await lazy.ping();
    assert.equal(lazy.isConnected, true);
    await host.close();
    connections.$testReset();
    columnars.$testReset();
    config.$testReset();
    // COLUMNAR_EAGER=false wins over a connection's own `eager: true` ...
    config.load({ sources: [testTool.source({ COLUMNAR_EAGER: 'false' })] });
    const forced = FakeDatabase.create('forced').configure({ eager: true }).attach();
    const off = new ColumnarHost();
    await off.connect();
    assert.equal(forced.$leyyo.isEager(), false);
    assert.equal(forced.isConnected, false);
    await off.close();
    connections.$testReset();
    columnars.$testReset();
    config.$testReset();
    // ... and COLUMNAR_EAGER=true over its `eager: false`.
    config.load({ sources: [testTool.source({ COLUMNAR_EAGER: 'true' })] });
    const kept = FakeDatabase.create('kept').configure({ eager: false }).attach();
    const on = new ColumnarHost();
    await on.connect();
    assert.equal(kept.isConnected, true);
    await on.close();
  });
});
