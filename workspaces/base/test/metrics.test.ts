import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MetricsService } from '@leyyo/app-infra';
import { columnarMetrics, columnars } from '@leyyo/columnar';
import { FakeDatabase, fakeLibraryError } from './fake.ts';

afterEach(() => {
  columnarMetrics.$testReset();
  columnars.$testReset();
  config.$testReset();
});

describe('[6.1] metrics', () => {
  test('[6.1.1] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    columnarMetrics.attach(service);
    columnarMetrics.attach(service);
    const db = FakeDatabase.create('main').configure({}).attach();
    await db.connect();
    await db.execute('SELECT id FROM t WHERE id = ?', [7]);
    db.native.next = fakeLibraryError('query', 'no such table');
    await assert.rejects(db.execute('SELECT * FROM missing'));
    await db.insert('events', [{ id: 1 }]);
    await db.ping();
    const text = await service.render();
    assert.ok(
      text.includes('columnar_operations_total{connection="main",op="connect",result="ok"} 1'),
    );
    assert.ok(
      text.includes('columnar_operations_total{connection="main",op="execute",result="ok"} 1'),
    );
    assert.ok(
      text.includes('columnar_operations_total{connection="main",op="execute",result="error"} 1'),
    );
    assert.ok(
      text.includes('columnar_operations_total{connection="main",op="insert",result="ok"} 1'),
    );
    assert.ok(
      text.includes('columnar_operations_total{connection="main",op="ping",result="ok"} 1'),
    );
    assert.ok(
      text.includes('columnar_operation_duration_seconds_count{connection="main",op="execute"} 2'),
    );
    // Never the statement or its values (nam.10.6).
    assert.ok(!text.includes('SELECT'));
    await db.close();
  });
});
