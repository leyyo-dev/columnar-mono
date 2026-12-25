import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { ColumnarHost, ColumnarUnavailableError, columnars } from '@leyyo/columnar';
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

describe('an aborted open', () => {
  test('[columnar-t288] a caller that joins an open in flight waits no longer than its own signal; the open goes on', async () => {
    const db = FakeDatabase.create('joined').configure({}).attach();
    const gate = Promise.withResolvers<undefined>();
    db.openGate = gate.promise;
    const first = db.connect();
    await testTool.settle(1);
    await assert.rejects(db.connect(AbortSignal.timeout(20)), ColumnarUnavailableError);
    await assert.rejects(db.connect(AbortSignal.abort()), ColumnarUnavailableError);
    gate.resolve(undefined);
    await first;
    assert.equal(db.opened.length, 1);
    await db.close();
  });

  test('[columnar-t281] an open its caller aborts fails at once, so the next connect opens again; the late client is closed', async () => {
    const db = FakeDatabase.create('aborted').configure({}).attach();
    let release = (): void => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const connecting = db.connect(controller.signal);
    // The open is on its way.
    await testTool.settle(1);
    controller.abort();
    await assert.rejects(connecting, ColumnarUnavailableError);
    db.openGate = undefined;
    // Aborted before it begins: nothing is opened.
    await assert.rejects(db.connect(controller.signal), ColumnarUnavailableError);
    assert.equal(db.opened.length, 0);
    await db.connect(new AbortController().signal);
    const live = db.native;
    release();
    await testTool.settle(5);
    assert.equal(db.native, live);
    assert.deepEqual(
      db.opened.map((c) => c.isClosed),
      [false, true],
    );
    await db.close();
  });

  test('[columnar-t282] the deadline of a shared first open reaches the driver, and the next call opens again', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const db = FakeDatabase.create('hung').configure({}).attach();
    const host = new ColumnarHost();
    await host.connect();
    db.openGate = new Promise<void>(() => undefined);
    await assert.rejects(db.ping());
    db.openGate = undefined;
    await db.ping();
    assert.equal(db.opened.length, 1);
    await host.close();
  });
});
