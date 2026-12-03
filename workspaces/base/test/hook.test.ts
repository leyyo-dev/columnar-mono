import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHooks, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars, type ColumnarOptions } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(() => {
  columnars.$testReset();
  sourceHooks.$testReset();
});

describe('hooks (docs/hooks.md)', () => {
  test('[columnar-t74] a hook object and a transport get opened and closed', async () => {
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
    assert.equal(opened.length, 1);
    testMatch.like(opened[0], {
      area: 'columnar',
      tech: 'fake',
      name: 'events',
      driver: 'FakeDatabase',
      given: 'options',
      fields: { queryTimeoutMs: 500 },
      omitted: [],
      hasNative: true,
    });
    assert.equal(opened[0]?.sharedWith, undefined);
    assert.equal(Number.isNaN(Date.parse(opened[0]?.openedAt ?? '')), false);
    await db.close();
    await testTool.settle();
    assert.equal(closed.length, 1);
    testMatch.like(closed[0], { area: 'columnar', tech: 'fake', name: 'events' });
    assert.ok((closed[0]?.openMs ?? NaN) >= 0);
    testMatch.same(
      transport.sent.map((s) => s.channel),
      ['columnar.opened', 'columnar.closed'],
    );
    testMatch.same(transport.sent[0]?.data, opened[0]);
  });

  test('[columnar-t75] without a hook nothing is built', async () => {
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
    // Only the range check of the options at attach reads them.
    testMatch.same(reads, 1);
    columnars.hook({});
    await db.connect();
    await testTool.settle();
    assert.ok(reads > 1);
  });

  test('[columnar-t243] a hook that never settles holds neither connect nor close', async () => {
    let calls = 0;
    const pending = (): Promise<void> => {
      calls += 1;
      return new Promise<void>(() => undefined);
    };
    columnars.hook({ opened: pending, closed: pending });
    const db = FakeDatabase.create('slow').configure({}).attach();
    await db.connect();
    assert.equal(db.isConnected, true);
    await db.close();
    await testTool.settle();
    assert.equal(calls, 2);
  });
});
