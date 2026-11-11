import {
  attachGuard,
  connections,
  DeveloperError,
  HookSet,
  sourceSettings,
  type ConfigClass,
  type ConfigRef,
  type HookTransport,
  type TransportHookOptions,
} from '@leyyo/core';
import { COLUMNAR_DEFAULT_NAME, type ColumnarBase, type ColumnarSettings } from './base.ts';
import type { ColumnarHook } from './hooks.ts';
import { columnars, type ColumnarPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = columnars as ColumnarPoolImpl;

/**
 * Creates a columnar connection from where its settings come from, its name, `.native(...)` and
 * its own hooks (`.hook(...)`), which the driver passes on to `ColumnarBase`.
 */
export type ColumnarFactory<D extends ColumnarBase, O extends object, C extends object, L> = (
  settings: ColumnarSettings<O, C>,
  name: string,
  native: L | undefined,
  hooks: HookSet<ColumnarHook> | undefined,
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
 * The setup of a columnar connection: `.configure(...)` (required), `.native(...)` (optional),
 * `.hook(...)` (optional), `.attach()` (optional). Each method but `.hook(...)` is called at most
 * once; a setup is attached once, and one left without `.attach()` is attached at the start. `L` is
 * the type of the library's own options.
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
  private _hooks: HookSet<ColumnarHook> | undefined;
  private _isUsed = false;
  private _isOptional = false;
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
    attachGuard.check({
      kind: 'columnar connection',
      name: this._name,
      owner: '@leyyo/columnar',
      skipCreator: true,
    });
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
   * Makes the connection optional: the application starts without it. When it cannot open, it is
   * logged once as down and tried again in the background; its operations fail at once with
   * `ColumnarUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.columnar.repeated-option`, `leyyo.columnar.attached`.
   */
  optional(): this {
    this._assertOpen();
    this._assertOnce(this._isOptional ? true : undefined, 'optional');
    this._isOptional = true;
    connections.markOptional('columnar', this._name);
    return this;
  }

  /**
   * Attaches a hook of this connection only (`docs/hooks.md` of leyyo/common-mono, section 1.1):
   * a `ColumnarHook`, or a transport whose `send` takes `columnar.opened` and `columnar.closed`.
   * The only setup method that may be called several times; each call adds a hook. A connection
   * with hooks of its own sends its events only to them, not to the defaults (`sourceHooks.hook`
   * of `@leyyo/core`, `columnars.hook`), unless a default was attached with `override`. Only the
   * application attaches.
   * @throws {DeveloperError} `leyyo.columnar.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: ColumnarHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    const hooks = this._hooks ?? new HookSet<ColumnarHook>('columnar', '@leyyo/columnar');
    hooks.add(value, options);
    this._hooks = hooks;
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
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its settings: the options themselves or the config section read at bootstrap.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure({ ... }) with the driver's options, or .configure(COLUMNAR_CLICKHOUSE_CONFIG) (the FQN of the driver's config).\nOr start with the static form: ColumnarClickhouse.named('${this._name}').configure(...).`,
        },
      );
    }
    this._isUsed = true;
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'columnar', name: this._name },
      COLUMNAR_DEFAULT_NAME,
    );
    return this._create(settings, this._name, this._native?.value, this._hooks);
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.columnar.repeated-option',
        `.${method}() can be called once on a columnar setup`,
        {
          method,
          hint: `Each setup method sets one group of settings; a second .${method}(...) would silently replace the first.`,
          fix: `Call .${method}(...) once on the "${this._name}" setup with everything it needs; for a second connection create another setup, e.g. ColumnarClickhouse.named('other-name').configure(...).`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.columnar.attached',
        'This columnar setup is already attached; create a new one',
        {
          hint: 'A setup builds its connection once, at .attach() or at bootstrap; changing it afterwards would not reach the connection.',
          fix: `Call .configure(...), .native(...) and .hook(...) before .attach() on the "${this._name}" setup; for another connection create a new setup, e.g. ColumnarClickhouse.named('other-name').configure(...).`,
        },
      );
    }
  }
}
