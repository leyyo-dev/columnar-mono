import { Readable } from 'node:stream';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  DeveloperError,
  errorTexts,
  GatewayTimeoutError,
  Injectable,
  logger,
  TooManyRequestsError,
  Logger,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  COLUMNAR_CLOSE_TIMEOUT_MS,
  COLUMNAR_LIMIT_DEFAULTS,
  ColumnarAuthenticationError,
  ColumnarConflictError,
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

describe('pool', () => {
  test('[columnar-t40] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').configure({}).attach();
    assert.equal(columnars.get(FakeDatabase, 'main'), main);
    assert.equal(
      testTool.codeOf(() => columnars.get(OtherDatabase, 'main')),
      'leyyo.columnar.wrong-class',
    );
  });
});

describe('setup', () => {
  test('[columnar-t41] each method is called once', () => {
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('a').configure({}).configure({})),
      'leyyo.core.setup.repeated-option',
    );
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('b').native({}).native({})),
      'leyyo.core.setup.repeated-option',
    );
  });

  test('[columnar-t42] .configure(...) is required; the options are read when the connection opens', async () => {
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('a').native({}).attach()),
      'leyyo.columnar.missing-options',
    );
    const db = FakeDatabase.create('c').configure({ queryTimeoutMs: 5 }).attach();
    await db.connect();
    testMatch.same(db.options, { queryTimeoutMs: 5 });
  });
});

describe('host', () => {
  test('[columnar-t43] opens every connection at bootstrap and closes them at shutdown', async () => {
    const one = FakeDatabase.create('one').configure({ eager: true }).attach();
    const two = FakeDatabase.create('two').configure({ eager: true }).attach();
    const host = new ColumnarHost();
    await host.connect();
    testMatch.same([one.isConnected, two.isConnected], [true, true]);
    const native = one.native;
    await host.close();
    testMatch.same([one.isConnected, two.isConnected], [false, false]);
    assert.equal(native.isClosed, true);
  });

  test('[columnar-t44] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken').configure({ eager: true }).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new ColumnarHost().connect());
    assert.ok(error instanceof ColumnarDatabaseError);
    testMatch.like(error.params, {
      connection: 'broken',
      op: 'connect',
    });
  });

  test('[columnar-t45] close waits for an open in flight and closes its client', async () => {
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
    assert.equal(db.opened.length, 1);
    assert.equal(db.opened[0]?.isClosed, true);
    assert.equal(db.isConnected, false);
  });
});

describe('execute and errors', () => {
  test('[columnar-t46] passes the statement and its parameters to the driver', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = { rows: [{ id: 1 }] };
    const result = await db.execute('SELECT id FROM t WHERE id = {id:UInt32}', { id: 1 });
    testMatch.same(result, { rows: [{ id: 1 }] });
    testMatch.same(db.native.calls, [
      { sql: 'SELECT id FROM t WHERE id = {id:UInt32}', params: { id: 1 } },
    ]);
  });

  test('[columnar-t47] runs nothing before connect', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await assert.rejects(db.execute('SELECT 1'), ColumnarUnavailableError);
    await assert.rejects(db.insert('t', [{ id: 1 }]), ColumnarUnavailableError);
    assert.equal(
      testTool.codeOf(() => db.native),
      'leyyo.columnar.not-open',
    );
  });

  test('[columnar-t48] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const original = fakeLibraryError('quota', 'too many queries');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.execute('SELECT 1'));
    assert.ok(error instanceof ColumnarQuotaError);
    testMatch.like(error.params, {
      connection: 'main',
      op: 'execute',
    });
    assert.ok(error.$causes.includes(original));
  });

  test('[columnar-t272] a refused statement answers a caller with its op and no connection or driver, while the service reads them', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('quota', 'too many queries');
    const error = await testTool.rejectionOf(db.execute('SELECT 1'));
    assert.ok(error instanceof ColumnarQuotaError);
    testMatch.like(error.params, { connection: 'main', driver: db.tech, op: 'execute' });
    assert.ok(error.message.includes('main'));
    const json = error.toPublicJSON();
    assert.deepEqual(json.params, { op: 'execute' });
    assert.equal(
      json.message,
      'Columnar database refused the statement: a limit was reached (execute)',
    );
    assert.equal(errorTexts.localize(error), json.message);
  });

  test('[columnar-t273] every error class of the package keeps the same params out of an answer', () => {
    const params = {
      connection: 'main',
      driver: 'fake',
      database: 'analytics',
      table: 'events',
      op: 'insert',
    };
    for (const cls of [
      ColumnarAuthenticationError,
      ColumnarConflictError,
      ColumnarDatabaseError,
      ColumnarQueryError,
      ColumnarQuotaError,
      ColumnarTimeoutError,
      ColumnarUnavailableError,
    ]) {
      const error = new cls(params);
      assert.deepEqual(error.toPublicJSON().params, { op: 'insert' }, cls.name);
      assert.equal(error.params['table'], 'events', cls.name);
    }
  });

  test('[columnar-t49] an unknown error is ColumnarDatabaseError; an error of the platform stays', () => {
    const db = FakeDatabase.create().configure({}).attach();
    assert.ok(db.mapError(fakeLibraryError('other')) instanceof ColumnarDatabaseError);
    const own = new ColumnarUnavailableError({ connection: 'x', op: 'y' });
    assert.equal(db.mapError(own), own);
  });

  test('[columnar-t50] a database without parameters refuses them', async () => {
    const db = FakeDatabase.create().configure({}).native({ hasParams: false }).attach();
    await db.connect();
    await assert.rejects(db.execute('SELECT 1', [1]), DeveloperError);
    testMatch.same(await db.execute('SELECT 1'), { rows: [] });
  });

  test('[columnar-t51] a temporary DNS failure (EAI_AGAIN) is a network code like a refused connection', () => {
    const db = FakeDatabase.create().configure({}).attach();
    const network = (code: unknown): boolean =>
      (db as unknown as { isNetworkCode(c: unknown): boolean }).isNetworkCode(code);
    for (const code of ['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND']) {
      assert.equal(network(code), true, code);
    }
    assert.equal(network('EPERM'), false);
  });

  test('[columnar-t52] every error class of the package comes back from mapError as it is', () => {
    const db = FakeDatabase.create().configure({}).attach();
    const params = { connection: 'x', op: 'y' };
    const own = [
      new ColumnarUnavailableError(params),
      new ColumnarAuthenticationError(params),
      new ColumnarTimeoutError(params),
      new ColumnarQuotaError(params),
      new ColumnarQueryError(params),
      new ColumnarDatabaseError(params),
    ];
    for (const error of own) {
      assert.equal(db.mapError(error), error, error.name);
    }
  });

  test('[columnar-t53] a limit of the database is a 429, never a 504 or a 503 (2026-11-15)', () => {
    const error = new ColumnarQuotaError({ connection: 'x', op: 'y' });
    assert.ok(error instanceof TooManyRequestsError);
    assert.equal(error.params['$status'], 429);
    assert.ok(!(error instanceof GatewayTimeoutError));
  });

  test('[columnar-t54] readJson keeps the digits of an integer beyond 2^53 as text', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    const readJson = (text: string): Promise<unknown> =>
      (db as unknown as { readJson(body: AsyncIterable<Uint8Array>): Promise<unknown> }).readJson(
        Readable.from([
          new TextEncoder().encode(text).subarray(0, 10),
          new TextEncoder().encode(text).subarray(10),
        ]),
      );
    testMatch.same(
      await readJson('{"big":12345678901234567891,"neg":-9007199254740993,"safe":42,"f":1.5}'),
      { big: '12345678901234567891', neg: '-9007199254740993', safe: 42, f: 1.5 },
    );
    testMatch.same(await readJson('[1e300, 9007199254740991, "12345678901234567891"]'), [
      1e300,
      9007199254740991,
      '12345678901234567891',
    ]);
    assert.equal(await readJson('  '), undefined);
  });
});

describe('insert', () => {
  test('[columnar-t55] passes the table and the rows to the driver', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    await db.insert('events', [{ id: 1 }, { id: 2 }]);
    testMatch.same(db.native.inserts, [{ table: 'events', rows: [{ id: 1 }, { id: 2 }] }]);
  });

  test('[columnar-t56] does nothing for no rows', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    await db.insert('events', []);
    testMatch.same(db.native.inserts, []);
  });

  test('[columnar-t57] maps the errors of the library with the operation `insert`', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('query', 'no such table');
    const error = await testTool.rejectionOf(db.insert('missing', [{ id: 1 }]));
    assert.ok(error instanceof ColumnarQueryError);
    testMatch.like(error.params, { op: 'insert' });
  });

  test('[columnar-t58] a database without insert refuses it', async () => {
    const db = FakeDatabase.create().configure({}).native({ hasInsert: false }).attach();
    await db.connect();
    await assert.rejects(db.insert('events', [{ id: 1 }]), DeveloperError);
    testMatch.same(db.native.inserts, []);
  });

  test('[columnar-t59] refuses a table name that is not a plain, optionally dotted, identifier', async () => {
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
      assert.equal((error as DeveloperError).code, 'leyyo.columnar.invalid-table', table);
    }
    testMatch.same(db.native.inserts, []);
    await db.insert('main.analytics.Events_$1', [{ id: 1 }]);
    assert.equal(db.native.inserts.length, 1);
  });
});

describe('injection', () => {
  test('[columnar-t60] injects a connection by its name and by its class', () => {
    @Injectable()
    class ReportService {
      @InjectColumnar()
      accessor main!: ColumnarBase;
      @InjectColumnar('events')
      accessor events!: ColumnarBase;
      @InjectColumnar(FakeDatabase, 'events')
      accessor typed!: FakeDatabase;
      @InjectColumnar(OtherDatabase, 'events')
      accessor wrong!: OtherDatabase;
    }
    const service = new ReportService();
    const main = FakeDatabase.create().configure({}).attach();
    const events = FakeDatabase.create('events').configure({}).attach();
    assert.equal(service.main, main);
    assert.equal(service.events, events);
    assert.equal(service.typed, events);
    assert.equal(
      testTool.codeOf(() => service.wrong),
      'leyyo.columnar.wrong-class',
    );
  });
});

describe('lost sessions', () => {
  test('[columnar-t61] a read whose session is lost runs again on a new client, opened once', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const first = db.native;
    first.next = fakeLibraryError('session', 'session expired');
    testMatch.same(await db.execute('/* report */ SELECT 1'), { rows: [] });
    assert.equal(db.opened.length, 2);
    assert.equal(first.isClosed, true);
    assert.equal(db.native, db.opened[1]);
    testMatch.same(db.native.calls, [{ sql: '/* report */ SELECT 1' }]);
  });

  test('[columnar-t62] a write or an insert is not run again; the next call uses the new client', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('session');
    await assert.rejects(db.execute('DELETE FROM events'), ColumnarUnavailableError);
    testMatch.same(db.native.calls, []);
    db.native.next = fakeLibraryError('session');
    await assert.rejects(db.insert('events', [{ id: 1 }]), ColumnarUnavailableError);
    testMatch.same(db.native.inserts, []);
    assert.equal(db.opened.length, 3);
    await db.execute('DELETE FROM events');
    testMatch.same(db.native.calls, [{ sql: 'DELETE FROM events' }]);
  });

  test('[columnar-t63] a renewal that cannot open keeps the connection, and the next call tries again', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    const first = db.native;
    first.next = fakeLibraryError('session');
    db.failOpen = fakeLibraryError('unavailable');
    await assert.rejects(db.execute('SELECT 1'), ColumnarUnavailableError);
    assert.equal(db.native, first);
    db.failOpen = undefined;
    first.next = fakeLibraryError('session');
    await db.execute('SELECT 1');
    assert.notEqual(db.native, first);
    await db.close();
    assert.equal(db.isConnected, false);
  });

  test('[columnar-t64] a SELECT ... INTO, a CTAS or a WITH ... INTO writes a table and is not run again', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    for (const sql of [
      'SELECT * INTO new_events FROM events',
      '(SELECT id\nINTO TEMP copy FROM events)',
      'CREATE TABLE copy AS SELECT * FROM events',
      'WITH e AS (SELECT 1) SELECT * INTO copy FROM e',
    ]) {
      db.native.next = fakeLibraryError('session');
      await assert.rejects(db.execute(sql), ColumnarUnavailableError, sql);
      testMatch.same(db.native.calls, [], sql);
    }
    // A string with the word into is still a read.
    db.native.next = fakeLibraryError('session');
    testMatch.same(await db.execute("SELECT 'into' AS word"), { rows: [] });
  });
  test('[columnar-t65] a renewal that cannot open is logged with its error as the error of the line, not as a field', async () => {
    const db = FakeDatabase.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('session');
    db.failOpen = fakeLibraryError('unavailable');
    const lines = logger.$testCapture();
    try {
      await assert.rejects(db.execute('SELECT 1'), ColumnarUnavailableError);
      const renewal = lines.filter(
        (l) => l.message === 'A lost session of a columnar connection could not be renewed',
      );
      assert.equal(renewal.length, 1);
      testMatch.same(renewal[0]?.fields, { database: 'main', driver: 'fake', op: 'execute' });
      assert.notEqual(renewal[0]?.error, undefined);
    } finally {
      logger.$testReset();
      db.failOpen = undefined;
    }
  });
});

describe('default limits', () => {
  test('[columnar-t66] a statement has a 5-minute limit by default; the options change it, 0 turns it off', async () => {
    const plain = FakeDatabase.create('plain').configure({}).attach();
    await plain.connect();
    assert.equal(plain.limitMs, COLUMNAR_LIMIT_DEFAULTS.queryTimeoutMs);
    assert.equal(COLUMNAR_LIMIT_DEFAULTS.queryTimeoutMs, 300_000);
    const short = FakeDatabase.create('short').configure({ queryTimeoutMs: 2000 }).attach();
    await short.connect();
    assert.equal(short.limitMs, 2000);
    const off = FakeDatabase.create('off').configure({ queryTimeoutMs: 0 }).attach();
    await off.connect();
    assert.equal(off.limitMs, undefined);
  });

  test('[columnar-t67] readJson refuses a body above maxResponseBytes and stops reading it; 0 turns it off', async () => {
    const readJson = (db: FakeDatabase, body: AsyncIterable<Uint8Array>): Promise<unknown> =>
      (
        db as unknown as { readJson(b: AsyncIterable<Uint8Array>, op?: string): Promise<unknown> }
      ).readJson(body, 'query');
    let pulled = 0;
    async function* chunks(): AsyncGenerator<Uint8Array> {
      for (let index = 0; index < 10; index++) {
        pulled++;
        await Promise.resolve();
        yield new TextEncoder().encode('[1,2,3,4,5]'.padEnd(10, ' ').slice(0, 10));
      }
    }
    const small = FakeDatabase.create('small').configure({ maxResponseBytes: 25 }).attach();
    const error = await testTool.rejectionOf(readJson(small, chunks()));
    assert.ok(error instanceof ColumnarQueryError);
    testMatch.like(error.params, { connection: 'small', op: 'query', maxResponseBytes: 25 });
    assert.equal(pulled, 3);
    const off = FakeDatabase.create('off').configure({ maxResponseBytes: 0 }).attach();
    const big = '[' + Array.from({ length: 1000 }, () => '1').join(',') + ']';
    assert.equal(
      ((await readJson(off, Readable.from([Buffer.from(big)]))) as unknown[]).length,
      1000,
    );
    assert.equal(COLUMNAR_LIMIT_DEFAULTS.maxResponseBytes, 64 * 1024 * 1024);
  });

  test('[columnar-t68] a cancel has a 5-second limit by default, the options change it, 0 turns it off; a failed one is a warning', () => {
    assert.equal(COLUMNAR_LIMIT_DEFAULTS.cancelTimeoutMs, 5000);
    const plain = FakeDatabase.create('plain').configure({}).attach();
    assert.equal(plain.cancelMs, 5000);
    const short = FakeDatabase.create('short').configure({ cancelTimeoutMs: 1234 }).attach();
    assert.equal(short.cancelMs, 1234);
    const off = FakeDatabase.create('off').configure({ cancelTimeoutMs: 0 }).attach();
    assert.equal(off.cancelMs, undefined);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    const refused = new ColumnarDatabaseError({ connection: 'plain', op: 'cancel' });
    try {
      plain.notStopped(refused, { queryId: 'q1' });
    } finally {
      vi.restoreAllMocks();
    }
    testMatch.same(warn.mock.calls, [
      [
        'A timed-out statement could not be stopped on the server',
        refused,
        { database: 'plain', driver: 'fake', queryId: 'q1' },
      ],
    ]);
  });
});

describe('host close', () => {
  test('[columnar-t69] a connection that fails to close is logged as a warning; the others still close', async () => {
    const one = FakeDatabase.create('one').configure({}).attach();
    const two = FakeDatabase.create('two').configure({}).attach();
    const host = new ColumnarHost();
    await host.connect();
    const broken = new ColumnarDatabaseError({ connection: 'one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.isConnected, false);
    testMatch.same(warn.mock.calls, [
      ['A columnar connection failed to close', broken, { database: 'one' }],
    ]);
  });

  test('[columnar-t70] a connection that never closes is given up after the close budget, 8 s by default, and named once', async () => {
    assert.equal(COLUMNAR_CLOSE_TIMEOUT_MS, 8000);
    const stuck = FakeDatabase.create('stuck').configure({ eager: true }).attach();
    const other = FakeDatabase.create('other').configure({ eager: true }).attach();
    const host = new ColumnarHost();
    await host.connect();
    stuck.shutGate = new Promise(() => undefined);
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close(50);
      assert.ok(Date.now() - startedAt < 1000);
      assert.equal(other.isConnected, false);
      assert.equal(stuck.isConnected, false);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A columnar connection did not close in time'))
          .map((l) => l.fields),
        [{ database: 'stuck', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
    }
  });

  test('[columnar-t220] the HookCall of the lifecycle gives the close its budget, never NaN', async () => {
    const stuck = FakeDatabase.create('stuck').configure({ eager: true }).attach();
    FakeDatabase.create('other').configure({ eager: true }).attach();
    const host = new ColumnarHost();
    await host.connect();
    stuck.shutGate = new Promise(() => undefined);
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close({ stage: 'shutdown', signal: new AbortController().signal, timeoutMs: 50 });
      assert.ok(Date.now() - startedAt < 1000);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A columnar connection did not close in time'))
          .map((l) => l.fields),
        [{ database: 'stuck', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
    }
  });
});

describe('settings out of range', () => {
  test('[columnar-t71] a time outside 0..2147483647 ms, a fraction or a negative size in the options is refused at attach', () => {
    for (const options of [
      { queryTimeoutMs: -1 },
      { queryTimeoutMs: 2_147_483_648 },
      { cancelTimeoutMs: 1.5 },
      { cancelTimeoutMs: Number.NaN },
      { maxResponseBytes: -1 },
    ]) {
      assert.throws(
        () => FakeDatabase.create('bad').configure(options).attach(),
        testMatch.error({ code: 'leyyo.columnar.invalid-options' }),
        JSON.stringify(options),
      );
      columnars.$testReset();
    }
    assert.ok(
      FakeDatabase.create('edge')
        .configure({ queryTimeoutMs: 0, cancelTimeoutMs: 2_147_483_647, maxResponseBytes: 0 })
        .attach(),
    );
  });
});
