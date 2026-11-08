import { afterEach, describe, expect, it } from 'vitest';
import type { HookTransport, SourceClosed, SourceOpened } from '@leyyo/core';
import { columnars, type ColumnarOptions } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A transport that keeps what it is sent. */
function fakeTransport(sent: { channel: string; data: object }[]): HookTransport {
  return {
    send: (channel, data) => {
      sent.push({ channel, data });
      return Promise.resolve();
    },
    request: () => Promise.reject(new Error('no request')),
    consume: () => Promise.resolve(() => Promise.resolve()),
  };
}

afterEach(() => {
  columnars.$testReset();
});

describe('[7.1] hooks (docs/hooks.md)', () => {
  it('[7.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    columnars.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    columnars.hook(fakeTransport(sent));
    const db = FakeDatabase.create('events')
      .configure({ queryTimeoutMs: 500 })
      .native({ hasParams: true })
      .attach();
    await db.connect();
    await settle();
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
    await settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'columnar', tech: 'fake', name: 'events' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(sent.map((s) => s.channel)).toEqual(['columnar.opened', 'columnar.closed']);
    expect(sent[0]?.data).toEqual(opened[0]);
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
    await settle();
    expect(reads).toBe(0);
    columnars.hook({});
    await db.connect();
    await settle();
    expect(reads).toBeGreaterThan(0);
  });

  it('[7.1.3] a failing hook does not fail connect or close', async () => {
    columnars.hook({
      opened: () => {
        throw new Error('sync');
      },
      closed: () => Promise.reject(new Error('down')),
    });
    columnars.hook({ opened: () => Promise.reject(new Error('down')) });
    const db = FakeDatabase.create().configure({}).attach();
    await expect(db.connect()).resolves.toBeUndefined();
    expect(db.isConnected).toBe(true);
    await expect(db.close()).resolves.toBeUndefined();
    await settle();
  });

  it('[7.1.4] $testReset forgets the hooks', async () => {
    const opened: SourceOpened[] = [];
    columnars.hook({ opened: (e) => void opened.push(e) });
    columnars.$testReset();
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    await settle();
    expect(opened).toHaveLength(0);
  });
});
