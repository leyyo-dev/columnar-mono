import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import { MetricsService } from '@leyyo/app-infra';
import { columnarMetrics, columnars } from '@leyyo/columnar';
import { FakeDatabase, FakeLibraryError } from './fake.ts';

afterEach(() => {
  columnarMetrics.$testReset();
  columnars.$testReset();
  config.$testReset();
});

describe('[6.1] metrics', () => {
  it('[6.1.1] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const service = new MetricsService();
    columnarMetrics.attach(service);
    columnarMetrics.attach(service);
    const db = FakeDatabase.create('main').configure({}).attach();
    await db.connect();
    await db.execute('SELECT id FROM t WHERE id = ?', [7]);
    db.native.next = new FakeLibraryError('query', 'no such table');
    await expect(db.execute('SELECT * FROM missing')).rejects.toThrow();
    await db.insert('events', [{ id: 1 }]);
    await db.ping();
    const text = await service.render();
    expect(text).toContain(
      'columnar_operations_total{connection="main",op="connect",result="ok"} 1',
    );
    expect(text).toContain(
      'columnar_operations_total{connection="main",op="execute",result="ok"} 1',
    );
    expect(text).toContain(
      'columnar_operations_total{connection="main",op="execute",result="error"} 1',
    );
    expect(text).toContain(
      'columnar_operations_total{connection="main",op="insert",result="ok"} 1',
    );
    expect(text).toContain('columnar_operations_total{connection="main",op="ping",result="ok"} 1');
    expect(text).toContain(
      'columnar_operation_duration_seconds_count{connection="main",op="execute"} 2',
    );
    // Never the statement or its values (nam.10.6).
    expect(text).not.toContain('SELECT');
    await db.close();
  });

  it('[6.1.2] nothing is measured before the metrics are attached', async () => {
    const db = FakeDatabase.create('quiet').configure({}).attach();
    await db.connect();
    await db.execute('SELECT 1');
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const service = new MetricsService();
    columnarMetrics.attach(service);
    expect(await service.render()).not.toContain('connection="quiet"');
    await db.close();
  });
});
