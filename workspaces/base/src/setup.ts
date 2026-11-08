import {
  attachGuard,
  DeveloperError,
  sourceSettings,
  type ConfigClass,
  type ConfigRef,
} from '@leyyo/core';
import { COLUMNAR_DEFAULT_NAME, type ColumnarBase, type ColumnarSettings } from './base.ts';
import { columnars, type ColumnarPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = columnars as ColumnarPoolImpl;

/** Creates a columnar connection from where its settings come from, its name and `.native(...)`. */
export type ColumnarFactory<D extends ColumnarBase, O extends object, C extends object, L> = (
  settings: ColumnarSettings<O, C>,
  name: string,
  native: L | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface ColumnarSetupLeyyo<D extends ColumnarBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `columnars`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.columnar.missing-options`, `leyyo.columnar.no-config`,
   * `leyyo.columnar.attached`.
   */
  build(): D;
}

/**
 * The setup of a columnar connection: `.configure(...)` (required), `.native(...)` (optional), `.attach()`.
 * Each method is called at most once; a setup is attached once, and one never attached stops the
 * start. `L` is the type of the library's own options.
 */
export class ColumnarSetup<
  D extends ColumnarBase,
  O extends object,
  C extends object = O,
  L = never,
> {
  private readonly _name: string;
  private readonly _create: ColumnarFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _isUsed = false;
  private _leyyo: ColumnarSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config class
   * (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: ColumnarFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? COLUMNAR_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    databasePool.track(this);
  }

  /**
   * The settings of the connection: its options (`{ url, user, password }`), or its config, read
   * at bootstrap from the environment and the config files: the FQN token (`COLUMNAR_CLICKHOUSE_CONFIG`),
   * the config class, or an arrow returning it. A connection named other than `main` reads
   * `<PREFIX>_<NAME>_*` (`COLUMNAR_CLICKHOUSE_REPORTS_URL`).
   * @throws {DeveloperError} `leyyo.columnar.repeated-option`, `leyyo.columnar.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, credential objects,
   * timeouts of the client). Leyyo's own settings win over them; the driver says which.
   * @throws {DeveloperError} `leyyo.columnar.repeated-option`, `leyyo.columnar.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = { value: options };
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.columnar.missing-options` without
   * `.configure(...)`, `leyyo.columnar.no-config`, `leyyo.columnar.attached`,
   * `leyyo.columnar.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'columnar connection',
      name: this._name,
      owner: '@leyyo/columnar',
    });
    const database = this._build();
    databasePool.add(this, database);
    return database;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): ColumnarSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        const database = this._build();
        databasePool.untrack(this);
        return database;
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.columnar.missing-options',
        'A columnar setup needs .configure(...) before .attach()',
        { name: this._name, method: 'configure' },
      );
    }
    this._isUsed = true;
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'columnar', name: this._name },
      COLUMNAR_DEFAULT_NAME,
    );
    return this._create(settings, this._name, this._native?.value);
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.columnar.repeated-option',
        `.${method}() can be called once on a columnar setup`,
        { method },
      );
    }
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
