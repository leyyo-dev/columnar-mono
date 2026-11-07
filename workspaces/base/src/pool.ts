import { DeveloperError } from '@leyyo/core';
import type { ColumnarDatabase } from './database.ts';

/**
 * A class of columnar connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface ColumnarDatabaseClass<D extends ColumnarDatabase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The columnar connections of the process, by name. */
export interface ColumnarPool {
  /**
   * The connection of the name (`default` when none is given).
   * @throws {DeveloperError} `leyyo.columnar.not-found` when there is none.
   */
  get(name?: string): ColumnarDatabase;
  /**
   * The connection of the name, typed by its class (`default` when no name is given).
   * @throws {DeveloperError} `leyyo.columnar.not-found` when there is none, `leyyo.columnar.wrong-class`
   * when it is of another class.
   */
  get<D extends ColumnarDatabase>(cls: ColumnarDatabaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): ColumnarDatabase | undefined;
  /** Every connection, in the order they were attached. */
  list(): ColumnarDatabase[];
  /** Only for tests: forgets every connection and setup without closing them. */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class ColumnarPoolImpl implements ColumnarPool {
  private readonly _databases = new Map<string, ColumnarDatabase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): ColumnarDatabase;
  /** The connection of the name, typed by its class. */
  get<D extends ColumnarDatabase>(cls: ColumnarDatabaseClass<D>, name?: string): D;
  get<D extends ColumnarDatabase>(
    clsOrName?: string | ColumnarDatabaseClass<D>,
    name?: string,
  ): ColumnarDatabase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? 'default';
    const found = this._databases.get(given);
    if (found === undefined) {
      throw new DeveloperError('leyyo.columnar.not-found', 'No columnar connection of this name', {
        name: given,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.columnar.wrong-class',
        'The columnar connection of this name is of another class',
        { name: given, expected: cls.name, actual: found.constructor.name },
      );
    }
    return found;
  }

  find(name = 'default'): ColumnarDatabase | undefined {
    return this._databases.get(name);
  }

  list(): ColumnarDatabase[] {
    return [...this._databases.values()];
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.columnar.duplicate-name`.
   */
  add(setup: object, database: ColumnarDatabase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.columnar.duplicate-name',
        'A columnar connection of this name is already attached',
        { name: database.name },
      );
    }
    this._databases.set(database.name, database);
  }

  /**
   * Stops the start when a setup was created and never attached.
   * @throws {DeveloperError} `leyyo.columnar.not-attached`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.columnar.not-attached',
        'A columnar setup was created but never attached',
        { count: this._pending.size },
      );
    }
  }
}

/** The columnar connections of the process: `columnars.get('reports')`. */
export const columnars: ColumnarPool = new ColumnarPoolImpl();
