import { attachGuard, DeveloperError } from '@leyyo/core';
import type { ColumnarDatabase } from './database.ts';
import { columnars, type ColumnarPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = columnars as ColumnarPoolImpl;

/** The options of `.columnar(...)`, the same for every driver. */
export interface ColumnarOptions {
  /** How long a statement may run; the driver stops it after that. */
  readonly queryTimeoutMs?: number;
}

/** Options a setup collects, by setup method; a driver adds its own methods'. */
export interface ColumnarSetupOptions {
  /** The options of `.columnar(...)`. */
  readonly columnar?: ColumnarOptions;
}

/** Creates the connection from the collected options; a driver passes a closure over its constructor. */
export type ColumnarFactory<D extends ColumnarDatabase, O extends ColumnarSetupOptions> = (
  options: Readonly<O>,
  name: string | undefined,
) => D;

/**
 * The setup of a columnar connection: `.columnar(...)`, the driver's own method, `.attach()`.
 * Exactly one of the driver's own methods is required. Each method is called at most once; a
 * setup is attached once, and one never attached stops the start.
 */
export class ColumnarSetup<D extends ColumnarDatabase, O extends ColumnarSetupOptions> {
  private readonly _name: string | undefined;
  private readonly _create: ColumnarFactory<D, O>;
  private readonly _required: readonly (keyof O & string)[];
  private readonly _options: Partial<O> = {};
  private _isUsed = false;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's methods of
   * which exactly one must be called (`['clickhouse']`, `['redshift', 'dataApi']`).
   */
  constructor(
    name: string | undefined,
    create: ColumnarFactory<D, O>,
    required: readonly (keyof O & string)[],
  ) {
    this._name = name;
    this._create = create;
    this._required = required;
    databasePool.track(this);
  }

  /**
   * The Leyyo options, the same for every driver; optional.
   * @throws {DeveloperError} `leyyo.columnar.repeated-option`, `leyyo.columnar.attached`.
   */
  columnar(options: ColumnarOptions): this {
    return this.set('columnar', options);
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.columnar.missing-options`
   * without one of the driver's methods, `leyyo.columnar.conflicting-options` with more than one,
   * `leyyo.columnar.attached`, `leyyo.columnar.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    const name = this._name ?? 'default';
    attachGuard.check({ kind: 'columnar connection', name, owner: '@leyyo/columnar' });
    const given = this._required.filter((k) => Object.hasOwn(this._options, k));
    if (given.length === 0) {
      throw new DeveloperError(
        'leyyo.columnar.missing-options',
        'A columnar setup needs the method of its driver before .attach()',
        { name, methods: this._required },
      );
    }
    if (given.length > 1) {
      throw new DeveloperError(
        'leyyo.columnar.conflicting-options',
        'A columnar setup takes only one of the methods of its driver',
        { name, methods: given },
      );
    }
    this._isUsed = true;
    const database = this._create(this._options as O, this._name);
    databasePool.add(this, database);
    return database;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.columnar.repeated-option`, `leyyo.columnar.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.columnar.repeated-option',
        `.${String(key)}() can be called once on a columnar setup`,
        { method: String(key) },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.columnar.attached',
        'This columnar setup is already attached; create a new one',
      );
    }
  }
}
