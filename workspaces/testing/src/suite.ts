import { afterAll, beforeAll, describe, test as vitestTest } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError } from '@leyyo/core';
import {
  ColumnarQueryError,
  ColumnarUnavailableError,
  type ColumnarBase,
  type ColumnarParams,
} from '@leyyo/columnar';

/**
 * The statements of the suite in the database's own dialect, on a table whose name the suite
 * gives: `id` an integer, `name` a text.
 */
export interface ColumnarSuiteDialect {
  /** Creates the table. */
  readonly create: (table: string) => string;
  /** Drops the table. */
  readonly drop: (table: string) => string;
  /** Inserts the row `(1, 'one')`, with the parameters of `params(1, 'one')` when given. */
  readonly insert: (table: string) => string;
  /** Selects `id` and `name` of every row, ordered by `id`. */
  readonly selectAll: (table: string) => string;
  /** The parameters of `insert`, in the database's own form; none for a database without them. */
  readonly params?: (id: number, name: string) => ColumnarParams;
  /** Whether `execute` tells how many rows a statement inserted. */
  readonly countsAffected: boolean;
}

/** What the suite runs on. */
export interface ColumnarSuiteTarget {
  /** Creates an attached, unopened connection; the name is unique per call. */
  readonly attach: (name: string) => ColumnarBase;
  /** The statements of the database. */
  readonly dialect: ColumnarSuiteDialect;
  /**
   * Tests the target cannot pass, by the key the suite gives them (`'3.1'`), with the
   * reason; for emulators that differ from the real service. They are skipped.
   */
  readonly gaps?: Readonly<Record<string, string>>;
  /**
   * Whether the driver writes records (`getRecord`, `setRecordIf`); `false` for a database that
   * cannot write one atomically (Druid, Pinot): the suite then checks that it refuses them.
   */
  readonly records?: boolean;
}

/**
 * The behaviour every columnar driver must have: `columnarSuite(2, { attach, dialect })`. The
 * suite opens the connection, works on a table of its own, drops it and closes the connection at
 * the end.
 */
export function columnarSuite(_file: number, target: ColumnarSuiteTarget): void {
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  const table = `leyyo_suite_${suffix.replace('-', '_')}`;
  const { dialect } = target;
  let db: ColumnarBase;

  /** `it`, skipped for a gap of the target. */
  const test = (id: string): typeof vitestTest =>
    target.gaps?.[id] === undefined ? vitestTest : (vitestTest.skip as typeof vitestTest);

  /** Every row of the table as `[id, name]`. */
  const rowsOf = async (): Promise<[number, string][]> => {
    const result = await db.execute<{ id: number | bigint | string; name: string }>(
      dialect.selectAll(table),
    );
    return result.rows.map((r) => [Number(r.id), r.name]);
  };

  beforeAll(async () => {
    db = target.attach(`suite-${suffix}`);
    await db.connect();
    await db.execute(dialect.create(table));
  });

  afterAll(async () => {
    if (db.isConnected) {
      await db.execute(dialect.drop(table));
      await db.close();
    }
  });

  describe(`execute`, () => {
    test('1.1')(`[columnar-t25] inserts a row with parameters`, async () => {
      const result = await db.execute(dialect.insert(table), dialect.params?.(1, 'one'));
      testMatch.same(result.rows, []);
      assert.equal(result.affected, dialect.countsAffected ? 1 : undefined);
    });

    test('1.2')(`[columnar-t26] selects rows`, async () => {
      testMatch.same(await rowsOf(), [[1, 'one']]);
    });
  });

  describe(`insert`, () => {
    test('2.1')(`[columnar-t27] loads rows by their column names`, async () => {
      await db.insert(table, [
        { id: 2, name: 'two' },
        { name: 'three', id: 3 },
      ]);
      testMatch.same(await rowsOf(), [
        [1, 'one'],
        [2, 'two'],
        [3, 'three'],
      ]);
    });

    test('2.2')(`[columnar-t28] does nothing for no rows`, async () => {
      await db.insert(table, []);
      assert.equal((await rowsOf()).length, 3);
    });

    test('2.3')(`[columnar-t29] an unknown table is ColumnarQueryError`, async () => {
      await assert.rejects(
        db.insert(`${table}_missing`, [{ id: 9, name: 'x' }]),
        ColumnarQueryError,
      );
    });
  });

  describe(`errors`, () => {
    test('3.1')(`[columnar-t30] a wrong statement is ColumnarQueryError`, async () => {
      await assert.rejects(db.execute(`SELEC id FROM ${table}`), ColumnarQueryError);
      await assert.rejects(db.execute(`SELECT nope FROM ${table}`), ColumnarQueryError);
      await assert.rejects(db.execute(`SELECT id FROM ${table}_missing`), ColumnarQueryError);
    });

    test('3.2')(`[columnar-t31] the error names the connection and the operation`, async () => {
      const error = await db.execute(`SELEC 1`).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof ColumnarQueryError);
      testMatch.like(error.params, {
        connection: db.name,
        driver: db.tech,
        op: 'execute',
      });
    });
  });

  describe(`connection`, () => {
    test('4.1')(`[columnar-t32] gives the native client while open`, () => {
      assert.equal(db.isConnected, true);
      assert.notEqual(db.native, undefined);
    });

    test('4.2')(
      `[columnar-t33] a closed connection runs nothing and has no native client`,
      async () => {
        const other = target.attach(`suite-${suffix}-closed`);
        await other.connect();
        await other.close();
        assert.equal(other.isConnected, false);
        await assert.rejects(other.execute(dialect.selectAll(table)), ColumnarUnavailableError);
        await assert.rejects(other.insert(table, [{ id: 9, name: 'x' }]), ColumnarUnavailableError);
        assert.throws(() => other.native, DeveloperError);
      },
    );
  });

  describe(`records`, () => {
    // The lease of a migration run of Velo's sales warehouse, under a key of this run only.
    const key = (name: string): string => `suite:${suffix}:${name}`;
    const hasRecords = target.records !== false;
    /** `test` for a driver with records, skipped for a gap or a driver without them. */
    const at = (id: string): typeof vitestTest =>
      hasRecords ? test(id) : (vitestTest.skip as typeof vitestTest);

    at('5.1')(
      `[columnar-t34] a missing record is written once; a second taker is refused`,
      async () => {
        const lease = key('lease-1');
        assert.equal(await db.getRecord(lease), undefined);
        assert.equal(await db.setRecordIf(lease, undefined, 'pod-a'), true);
        assert.equal(await db.setRecordIf(lease, undefined, 'pod-b'), false);
        assert.equal(await db.getRecord(lease), 'pod-a');
        assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), true);
      },
    );

    at('5.2')(
      `[columnar-t35] a record is written from the value read; a stale value is refused`,
      async () => {
        const lease = key('lease-2');
        await db.setRecordIf(lease, undefined, 'pod-a|100');
        assert.equal(await db.setRecordIf(lease, 'pod-a|100', 'pod-b|200'), true);
        assert.equal(await db.setRecordIf(lease, 'pod-a|100', 'pod-c|300'), false);
        assert.equal(await db.getRecord(lease), 'pod-b|200');
        assert.equal(await db.setRecordIf(lease, 'pod-b|200', undefined), true);
      },
    );

    at('5.3')(`[columnar-t36] a record is removed only while it holds the value`, async () => {
      const lease = key('lease-3');
      await db.setRecordIf(lease, undefined, 'pod-a');
      assert.equal(await db.setRecordIf(lease, 'pod-b', undefined), false);
      assert.equal(await db.getRecord(lease), 'pod-a');
      assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), true);
      assert.equal(await db.getRecord(lease), undefined);
      assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), false);
      assert.equal(await db.setRecordIf(lease, undefined, 'pod-c'), true);
      assert.equal(await db.getRecord(lease), 'pod-c');
      await db.setRecordIf(lease, 'pod-c', undefined);
    });

    at('5.4')(`[columnar-t37] of many takers at once, one wins`, async () => {
      const lease = key('lease-4');
      const won = await Promise.all(
        ['pod-a', 'pod-b', 'pod-c', 'pod-d'].map((pod) => db.setRecordIf(lease, undefined, pod)),
      );
      assert.equal(won.filter((w) => w).length, 1);
      const holder = await db.getRecord(lease);
      assert.ok(holder !== undefined);
      await db.setRecordIf(lease, holder, undefined);
    });

    at('5.5')(`[columnar-t38] a key that is no plain text is a developer error`, async () => {
      await assert.rejects(
        db.getRecord('lease 1'),
        (e: unknown) =>
          e instanceof DeveloperError && e.code === 'leyyo.columnar.invalid-record-key',
      );
    });

    (hasRecords ? vitestTest.skip : vitestTest)(
      `[columnar-t39] a database without records refuses them`,
      async () => {
        await assert.rejects(
          db.setRecordIf(key('lease-6'), undefined, 'pod-a'),
          (e: unknown) =>
            e instanceof DeveloperError && e.code === 'leyyo.columnar.no-compare-and-set',
        );
      },
    );
  });
}
