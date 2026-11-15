import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError, GatewayTimeoutError, Injectable, TooManyRequestsError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarHost,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  InjectColumnar,
  columnars,
  type ColumnarBase,
} from '@leyyo/columnar';
import { FakeDatabase, fakeLibraryError, OtherDatabase } from './fake.ts';

afterEach(() => {
  columnars.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.3] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').configure({}).attach();
    expect(columnars.get(FakeDatabase, 'main')).toBe(main);
    expect(testTool.codeOf(() => columnars.get(OtherDatabase, 'main'))).toBe(
      'leyyo.columnar.wrong-class',
    );
  });
});

describe('[3.2] setup', () => {
  it('[3.2.2] each method is called once', () => {
    expect(testTool.codeOf(() => FakeDatabase.create('a').configure({}).configure({}))).toBe(
      'leyyo.columnar.repeated-option',
    );
    expect(testTool.codeOf(() => FakeDatabase.create('b').native({}).native({}))).toBe(
      'leyyo.columnar.repeated-option',
    );
  });

  it('[3.2.3] .configure(...) is required; the options are read when the connection opens', async () => {
    expect(testTool.codeOf(() => FakeDatabase.create('a').native({}).attach())).toBe(
      'leyyo.columnar.missing-options',
    );
    const db = FakeDatabase.create('c').configure({ queryTimeoutMs: 5 }).attach();
    await db.connect();
    expect(db.options).toEqual({ queryTimeoutMs: 5 });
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

  it('[3.3.3] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken').configure({}).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new ColumnarHost().connect());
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
    expect(testTool.codeOf(() => db.native)).toBe('leyyo.columnar.not-open');
  });

  it('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const original = fakeLibraryError('quota', 'too many queries');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.execute('SELECT 1'));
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

  it('[3.4.6] a temporary DNS failure (EAI_AGAIN) is a network code like a refused connection', () => {
    const db = FakeDatabase.create().configure({}).attach();
    const network = (code: unknown): boolean =>
      (db as unknown as { isNetworkCode(c: unknown): boolean }).isNetworkCode(code);
    for (const code of ['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND']) {
      expect(network(code), code).toBe(true);
    }
    expect(network('EPERM')).toBe(false);
  });

  it('[3.4.7] every error class of the package comes back from mapError as it is', () => {
    const db = FakeDatabase.create().configure({}).attach();
    const params = { database: 'x', op: 'y' };
    const own = [
      new ColumnarUnavailableError(params),
      new ColumnarAuthenticationError(params),
      new ColumnarTimeoutError(params),
      new ColumnarQuotaError(params),
      new ColumnarQueryError(params),
      new ColumnarDatabaseError(params),
    ];
    for (const error of own) {
      expect(db.mapError(error), error.name).toBe(error);
    }
  });

  it('[3.4.8] a limit of the database is a 429, never a 504 or a 503 (2026-11-15)', () => {
    const error = new ColumnarQuotaError({ database: 'x', op: 'y' });
    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect(error.params['$status']).toBe(429);
    expect(error).not.toBeInstanceOf(GatewayTimeoutError);
  });

  it('[3.4.9] readJson keeps the digits of an integer beyond 2^53 as text', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    const readJson = (text: string): Promise<unknown> =>
      (db as unknown as { readJson(body: AsyncIterable<Uint8Array>): Promise<unknown> }).readJson(
        Readable.from([
          new TextEncoder().encode(text).subarray(0, 10),
          new TextEncoder().encode(text).subarray(10),
        ]),
      );
    expect(
      await readJson('{"big":12345678901234567891,"neg":-9007199254740993,"safe":42,"f":1.5}'),
    ).toEqual({ big: '12345678901234567891', neg: '-9007199254740993', safe: 42, f: 1.5 });
    expect(await readJson('[1e300, 9007199254740991, "12345678901234567891"]')).toEqual([
      1e300,
      9007199254740991,
      '12345678901234567891',
    ]);
    expect(await readJson('  ')).toBeUndefined();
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
    const error = await testTool.rejectionOf(db.insert('missing', [{ id: 1 }]));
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
      const error = await testTool.rejectionOf(db.insert(table, [{ id: 1 }]));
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
    expect(testTool.codeOf(() => service.wrong)).toBe('leyyo.columnar.wrong-class');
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

  it('[3.7.4] a SELECT ... INTO, a CTAS or a WITH ... INTO writes a table and is not run again', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    for (const sql of [
      'SELECT * INTO new_events FROM events',
      '(SELECT id\nINTO TEMP copy FROM events)',
      'CREATE TABLE copy AS SELECT * FROM events',
      'WITH e AS (SELECT 1) SELECT * INTO copy FROM e',
    ]) {
      db.native.next = fakeLibraryError('session');
      await expect(db.execute(sql), sql).rejects.toThrow(ColumnarUnavailableError);
      expect(db.native.calls, sql).toEqual([]);
    }
    // A string with the word into is still a read.
    db.native.next = fakeLibraryError('session');
    expect(await db.execute("SELECT 'into' AS word")).toEqual({ rows: [] });
  });
});
