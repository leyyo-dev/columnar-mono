import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('a connection opened on its first call', () => {
  test('[columnar-t223] stays idle at start (UP in its health check without a ping while optional; a required one is opened by its check), opens on its first call once for concurrent calls', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    const lazy = FakeDatabase.create('lazy').configure({}).optional().attach();
    const needed = FakeDatabase.create('needed').configure({}).attach();
    let release: () => void = () => undefined;
    lazy.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const host = new ColumnarHost();
    await host.connect();
    try {
      assert.equal(lazy.direction, 'outbound');
      assert.equal(lazy.$leyyo.isEager(), false);
      assert.equal(lazy.isConnected, false);
      assert.equal(lazy.opened.length, 0);
      assert.equal(connections.find('columnar', 'lazy')?.isIdle, true);
      assert.throws(() => lazy.native, testMatch.error({ code: 'leyyo.columnar.not-open' }));
      // The health check of an idle optional connection is UP and opens nothing.
      const check = infra.checks.get('columnar-lazy');
      assert.notEqual(check, undefined);
      const ping = vi.spyOn(lazy, 'ping');
      testMatch.like(await check?.check(new AbortController().signal), {
        status: 'UP',
        details: { connection: 'idle' },
      });
      assert.equal(ping.mock.calls.length, 0);
      assert.equal(lazy.opened.length, 0);
      // Two first calls at once share one open.
      const first = lazy.execute('SELECT 1');
      const second = lazy.insert('sales', []);
      release();
      testMatch.same(await Promise.all([first, second]), [{ rows: [] }, undefined]);
      assert.equal(lazy.opened.length, 1);
      assert.equal(lazy.isConnected, true);
      assert.equal(connections.find('columnar', 'lazy')?.isIdle, false);
      // Opened, the check runs the ping.
      await check?.check(new AbortController().signal);
      assert.equal(ping.mock.calls.length, 1);
      // A required connection left idle is opened by its check, so a server that is down reads
      // DOWN before the first call.
      assert.equal(needed.opened.length, 0);
      const neededCheck = infra.checks.get('columnar-needed');
      assert.ok(neededCheck !== undefined);
      // The check resolves (UP) with what the ping gives, nothing.
      assert.equal(await neededCheck.check(new AbortController().signal), undefined);
      assert.equal(needed.opened.length, 1);
      assert.equal(needed.isConnected, true);
    } finally {
      await host.close();
    }
  });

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
