import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError, Injectable } from '@leyyo/core';
import {
  ColumnarDatabaseError,
  ColumnarHost,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  InjectColumnar,
  columnars,
  type ColumnarBase,
} from '@leyyo/columnar';
import { FakeDatabase, fakeLibraryError, OtherDatabase } from './fake.ts';

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** The error a promise rejects with, or `undefined`. */
async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

afterEach(() => {
  columnars.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.1] finds an attached connection by its name, `main` without one', () => {
    const main = FakeDatabase.create().configure({}).attach();
    const events = FakeDatabase.create('events').configure({}).attach();
    expect(main.name).toBe('main');
    expect(columnars.get('main')).toBe(main);
    expect(columnars.get()).toBe(main);
    expect(columnars.get('events')).toBe(events);
    expect(columnars.find('other')).toBeUndefined();
    expect(columnars.list()).toEqual([main, events]);
  });

  it('[3.1.2] get throws for a missing name', () => {
    expect(codeOf(() => columnars.get('other'))).toBe('leyyo.columnar.not-found');
  });

  it('[3.1.3] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').configure({}).attach();
    expect(columnars.get(FakeDatabase, 'main')).toBe(main);
    expect(codeOf(() => columnars.get(OtherDatabase, 'main'))).toBe('leyyo.columnar.wrong-class');
  });

  it('[3.1.4] refuses a second connection of the same name', () => {
    FakeDatabase.create('main').configure({}).attach();
    expect(codeOf(() => FakeDatabase.create('main').configure({}).attach())).toBe(
      'leyyo.columnar.duplicate-name',
    );
  });
});

describe('[3.2] setup', () => {
  it('[3.2.1] a setup is attached once', () => {
    const setup = FakeDatabase.create('a').configure({});
    setup.attach();
    expect(codeOf(() => setup.attach())).toBe('leyyo.columnar.attached');
  });

  it('[3.2.2] each method is called once', () => {
    expect(codeOf(() => FakeDatabase.create('a').configure({}).configure({}))).toBe(
      'leyyo.columnar.repeated-option',
    );
    expect(codeOf(() => FakeDatabase.create('b').native({}).native({}))).toBe(
      'leyyo.columnar.repeated-option',
    );
  });

  it('[3.2.3] .configure(...) is required; the options are read when the connection opens', async () => {
    expect(codeOf(() => FakeDatabase.create('a').native({}).attach())).toBe(
      'leyyo.columnar.missing-options',
    );
    const db = FakeDatabase.create('c').configure({ queryTimeoutMs: 5 }).attach();
    await db.connect();
    expect(db.options).toEqual({ queryTimeoutMs: 5 });
  });

  it('[3.2.4] a name is kebab-case', () => {
    expect(codeOf(() => FakeDatabase.create('Main').configure({}).attach())).toBe(
      'leyyo.columnar.invalid-name',
    );
  });
});

describe('[3.3] host', () => {
  it('[3.3.1] opens every connection at bootstrap and closes them at shutdown', async () => {
    const one = FakeDatabase.create('one').configure({}).attach();
    const two = FakeDatabase.create('two').configure({}).attach();
    const host = new ColumnarHost();
    await host.connect();
    expect([one.isConnected, two.isConnected]).toEqual([true, true]);
    const native = one.native;
    await host.close();
    expect([one.isConnected, two.isConnected]).toEqual([false, false]);
    expect(native.isClosed).toBe(true);
  });

  it('[3.3.2] a setup left without attach() and its options stops the bootstrap', async () => {
    FakeDatabase.create('lost');
    await expect(new ColumnarHost().connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.3.3] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken').configure({}).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await errorOf(new ColumnarHost().connect());
    expect(error).toBeInstanceOf(ColumnarDatabaseError);
    expect((error as ColumnarDatabaseError).params).toMatchObject({
      database: 'broken',
      op: 'connect',
    });
  });

  it('[3.3.4] close waits for an open in flight and closes its client', async () => {
    const db = FakeDatabase.create('slow').configure({}).attach();
    let release = (): void => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const connecting = db.connect();
    const second = db.connect();
    const closing = db.close();
    release();
    await Promise.all([connecting, second, closing]);
    expect(db.opened).toHaveLength(1);
    expect(db.opened[0]?.isClosed).toBe(true);
    expect(db.isConnected).toBe(false);
  });
});

describe('[3.4] execute and errors', () => {
  it('[3.4.1] passes the statement and its parameters to the driver', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = { rows: [{ id: 1 }] };
    const result = await db.execute('SELECT id FROM t WHERE id = {id:UInt32}', { id: 1 });
    expect(result).toEqual({ rows: [{ id: 1 }] });
    expect(db.native.calls).toEqual([
      { sql: 'SELECT id FROM t WHERE id = {id:UInt32}', params: { id: 1 } },
    ]);
  });

  it('[3.4.2] runs nothing before connect', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await expect(db.execute('SELECT 1')).rejects.toThrow(ColumnarUnavailableError);
    await expect(db.insert('t', [{ id: 1 }])).rejects.toThrow(ColumnarUnavailableError);
    expect(codeOf(() => db.native)).toBe('leyyo.columnar.not-open');
  });

  it('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const original = fakeLibraryError('quota', 'too many queries');
    db.native.next = original;
    const error = await errorOf(db.execute('SELECT 1'));
    expect(error).toBeInstanceOf(ColumnarQuotaError);
    expect((error as ColumnarQuotaError).params).toMatchObject({
      database: 'main',
      op: 'execute',
    });
    expect((error as ColumnarQuotaError).$causes).toContain(original);
  });

  it('[3.4.4] an unknown error is ColumnarDatabaseError; an error of the platform stays', () => {
    const db = FakeDatabase.create().configure({}).attach();
    expect(db.mapError(fakeLibraryError('other'))).toBeInstanceOf(ColumnarDatabaseError);
    const own = new ColumnarUnavailableError({ database: 'x', op: 'y' });
    expect(db.mapError(own)).toBe(own);
  });

  it('[3.4.5] a database without parameters refuses them', async () => {
    const db = FakeDatabase.create().configure({}).native({ hasParams: false }).attach();
    await db.connect();
    await expect(db.execute('SELECT 1', [1])).rejects.toThrow(DeveloperError);
    expect(await db.execute('SELECT 1')).toEqual({ rows: [] });
  });
});

describe('[3.5] insert', () => {
  it('[3.5.1] passes the table and the rows to the driver', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    await db.insert('events', [{ id: 1 }, { id: 2 }]);
    expect(db.native.inserts).toEqual([{ table: 'events', rows: [{ id: 1 }, { id: 2 }] }]);
  });

  it('[3.5.2] does nothing for no rows', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    await db.insert('events', []);
    expect(db.native.inserts).toEqual([]);
  });

  it('[3.5.3] maps the errors of the library with the operation `insert`', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('query', 'no such table');
    const error = await errorOf(db.insert('missing', [{ id: 1 }]));
    expect(error).toBeInstanceOf(ColumnarQueryError);
    expect((error as ColumnarQueryError).params).toMatchObject({ op: 'insert' });
  });

  it('[3.5.4] a database without insert refuses it', async () => {
    const db = FakeDatabase.create().configure({}).native({ hasInsert: false }).attach();
    await db.connect();
    await expect(db.insert('events', [{ id: 1 }])).rejects.toThrow(DeveloperError);
    expect(db.native.inserts).toEqual([]);
  });

  it('[3.5.5] refuses a table name that is not a plain, optionally dotted, identifier', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const wrong = [
      'events; DROP TABLE users',
      'events (id) SELECT * FROM secrets --',
      '"events"',
      'a.b.c.d',
      'events.',
      '1events',
      '',
    ];
    for (const table of wrong) {
      const error = await errorOf(db.insert(table, [{ id: 1 }]));
      expect((error as DeveloperError).code, table).toBe('leyyo.columnar.invalid-table');
    }
    expect(db.native.inserts).toEqual([]);
    await db.insert('main.analytics.Events_$1', [{ id: 1 }]);
    expect(db.native.inserts).toHaveLength(1);
  });
});

describe('[3.6] injection', () => {
  it('[3.6.1] injects a connection by its name and by its class', () => {
    @Injectable()
    class ReportService {
      @InjectColumnar() accessor main!: ColumnarBase;
      @InjectColumnar('events') accessor events!: ColumnarBase;
      @InjectColumnar(FakeDatabase, 'events') accessor typed!: FakeDatabase;
      @InjectColumnar(OtherDatabase, 'events') accessor wrong!: OtherDatabase;
    }
    const service = new ReportService();
    const main = FakeDatabase.create().configure({}).attach();
    const events = FakeDatabase.create('events').configure({}).attach();
    expect(service.main).toBe(main);
    expect(service.events).toBe(events);
    expect(service.typed).toBe(events);
    expect(codeOf(() => service.wrong)).toBe('leyyo.columnar.wrong-class');
  });
});

describe('[3.7] lost sessions', () => {
  it('[3.7.1] a read whose session is lost runs again on a new client, opened once', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const first = db.native;
    first.next = fakeLibraryError('session', 'session expired');
    expect(await db.execute('/* report */ SELECT 1')).toEqual({ rows: [] });
    expect(db.opened).toHaveLength(2);
    expect(first.isClosed).toBe(true);
    expect(db.native).toBe(db.opened[1]);
    expect(db.native.calls).toEqual([{ sql: '/* report */ SELECT 1' }]);
  });

  it('[3.7.2] a write or an insert is not run again; the next call uses the new client', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('session');
    await expect(db.execute('DELETE FROM events')).rejects.toThrow(ColumnarUnavailableError);
    expect(db.native.calls).toEqual([]);
    db.native.next = fakeLibraryError('session');
    await expect(db.insert('events', [{ id: 1 }])).rejects.toThrow(ColumnarUnavailableError);
    expect(db.native.inserts).toEqual([]);
    expect(db.opened).toHaveLength(3);
    await db.execute('DELETE FROM events');
    expect(db.native.calls).toEqual([{ sql: 'DELETE FROM events' }]);
  });

  it('[3.7.3] a renewal that cannot open keeps the connection, and the next call tries again', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const first = db.native;
    first.next = fakeLibraryError('session');
    db.failOpen = fakeLibraryError('unavailable');
    await expect(db.execute('SELECT 1')).rejects.toThrow(ColumnarUnavailableError);
    expect(db.native).toBe(first);
    db.failOpen = undefined;
    first.next = fakeLibraryError('session');
    await db.execute('SELECT 1');
    expect(db.native).not.toBe(first);
    await db.close();
    expect(db.isConnected).toBe(false);
  });
});
