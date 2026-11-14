import { afterEach, describe, expect, it } from 'vitest';
import { sourceHooks, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { columnars, type ColumnarOptions } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(() => {
  columnars.$testReset();
  sourceHooks.$testReset();
});

describe('[7.1] hooks (docs/hooks.md)', () => {
  it('[7.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const transport = testTool.transport();
    columnars.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    columnars.hook(transport);
    const db = FakeDatabase.create('events')
      .configure({ queryTimeoutMs: 500 })
      .native({ hasParams: true })
      .attach();
    await db.connect();
    await testTool.settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      area: 'columnar',
      tech: 'fake',
      name: 'events',
      driver: 'FakeDatabase',
      given: 'options',
      fields: { queryTimeoutMs: 500 },
      omitted: [],
      hasNative: true,
    });
    expect(opened[0]?.sharedWith).toBeUndefined();
    expect(Number.isNaN(Date.parse(opened[0]?.openedAt ?? ''))).toBe(false);
    await db.close();
    await testTool.settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'columnar', tech: 'fake', name: 'events' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(transport.sent.map((s) => s.channel)).toEqual(['columnar.opened', 'columnar.closed']);
    expect(transport.sent[0]?.data).toEqual(opened[0]);
  });

  it('[7.1.2] without a hook nothing is built', async () => {
    let reads = 0;
    const options: ColumnarOptions = {
      get queryTimeoutMs(): number {
        reads += 1;
        return 500;
      },
    };
    const db = FakeDatabase.create().configure(options).attach();
    await db.connect();
    await db.close();
    await testTool.settle();
    expect(reads).toBe(0);
    columnars.hook({});
    await db.connect();
    await testTool.settle();
    expect(reads).toBeGreaterThan(0);
  });
});
