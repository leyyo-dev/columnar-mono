import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  ColumnarQueryError,
  ColumnarUnavailableError,
  type ColumnarDatabase,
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
  readonly attach: (name: string) => ColumnarDatabase;
  /** The statements of the database. */
  readonly dialect: ColumnarSuiteDialect;
  /**
   * Tests the target cannot pass, by their id within the file (`'3.1'` for `[2.3.1]`), with the
   * reason; for emulators that differ from the real service. They are skipped.
   */
  readonly gaps?: Readonly<Record<string, string>>;
}

/**
 * The behaviour every columnar driver must have: `columnarSuite(2, { attach, dialect })`. The
 * suite opens the connection, works on a table of its own, drops it and closes the connection at
 * the end.
 */
export function columnarSuite(file: number, target: ColumnarSuiteTarget): void {
  const n = String(file);
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  const table = `leyyo_suite_${suffix.replace('-', '_')}`;
  const { dialect } = target;
  let db: ColumnarDatabase;

  /** `it`, skipped for a gap of the target. */
  const test = (id: string): typeof it =>
    target.gaps?.[id] === undefined ? it : (it.skip as typeof it);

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

  describe(`[${n}.1] execute`, () => {
    test('1.1')(`[${n}.1.1] inserts a row with parameters`, async () => {
      const result = await db.execute(dialect.insert(table), dialect.params?.(1, 'one'));
      expect(result.rows).toEqual([]);
      expect(result.affected).toBe(dialect.countsAffected ? 1 : undefined);
    });

    test('1.2')(`[${n}.1.2] selects rows`, async () => {
      expect(await rowsOf()).toEqual([[1, 'one']]);
    });
  });

  describe(`[${n}.2] insert`, () => {
    test('2.1')(`[${n}.2.1] loads rows by their column names`, async () => {
      await db.insert(table, [
        { id: 2, name: 'two' },
        { name: 'three', id: 3 },
      ]);
      expect(await rowsOf()).toEqual([
        [1, 'one'],
        [2, 'two'],
        [3, 'three'],
      ]);
    });

    test('2.2')(`[${n}.2.2] does nothing for no rows`, async () => {
      await db.insert(table, []);
      expect(await rowsOf()).toHaveLength(3);
    });

    test('2.3')(`[${n}.2.3] an unknown table is ColumnarQueryError`, async () => {
      await expect(db.insert(`${table}_missing`, [{ id: 9, name: 'x' }])).rejects.toThrow(
        ColumnarQueryError,
      );
    });
  });

  describe(`[${n}.3] errors`, () => {
    test('3.1')(`[${n}.3.1] a wrong statement is ColumnarQueryError`, async () => {
      await expect(db.execute(`SELEC id FROM ${table}`)).rejects.toThrow(ColumnarQueryError);
      await expect(db.execute(`SELECT nope FROM ${table}`)).rejects.toThrow(ColumnarQueryError);
      await expect(db.execute(`SELECT id FROM ${table}_missing`)).rejects.toThrow(
        ColumnarQueryError,
      );
    });

    test('3.2')(`[${n}.3.2] the error names the connection and the operation`, async () => {
      const error = await db.execute(`SELEC 1`).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ColumnarQueryError);
      expect((error as ColumnarQueryError).params).toMatchObject({
        database: db.name,
        op: 'execute',
      });
    });
  });

  describe(`[${n}.4] connection`, () => {
    test('4.1')(`[${n}.4.1] gives the native client while open`, () => {
      expect(db.isConnected).toBe(true);
      expect(db.native).toBeDefined();
    });

    test('4.2')(
      `[${n}.4.2] a closed connection runs nothing and has no native client`,
      async () => {
        const other = target.attach(`suite-${suffix}-closed`);
        await other.connect();
        await other.close();
        expect(other.isConnected).toBe(false);
        await expect(other.execute(dialect.selectAll(table))).rejects.toThrow(
          ColumnarUnavailableError,
        );
        await expect(other.insert(table, [{ id: 9, name: 'x' }])).rejects.toThrow(
          ColumnarUnavailableError,
        );
        expect(() => other.native).toThrow(DeveloperError);
      },
    );
  });
}
