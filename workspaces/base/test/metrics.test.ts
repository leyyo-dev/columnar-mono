import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { columnarMetrics, columnars } from '@leyyo/columnar';
import { FakeDatabase, fakeLibraryError } from './fake.ts';
import { recordedCount, recordedLabelValues, recordedTotal } from './recorded.ts';

afterEach(async () => {
  columnarMetrics.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('metrics', () => {
  test('[columnar-t76] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const db = FakeDatabase.create('main').configure({}).attach();
    await db.connect();
    await db.execute('SELECT id FROM t WHERE id = ?', [7]);
    db.native.next = fakeLibraryError('query', 'no such table');
    await assert.rejects(db.execute('SELECT * FROM missing'));
    await db.insert('events', [{ id: 1 }]);
    await db.ping();
    const total = (op: string, result: string): number =>
      recordedTotal(infra, 'columnar_operations_total', { connection: 'main', op, result });
    assert.equal(total('connect', 'ok'), 1);
    assert.equal(total('execute', 'ok'), 1);
    assert.equal(total('execute', 'error'), 1);
    assert.equal(total('insert', 'ok'), 1);
    assert.equal(total('ping', 'ok'), 1);
    const duration = 'columnar_operation_duration_seconds';
    assert.equal(recordedCount(infra, duration, { connection: 'main', op: 'execute' }), 2);
    // Never the statement, its values or a table (nam.10.6).
    const labels = recordedLabelValues(infra);
    assert.ok(!labels.some((v) => v.includes('SELECT') || v.includes('events') || v === '7'));
    await db.close();
  });
});
