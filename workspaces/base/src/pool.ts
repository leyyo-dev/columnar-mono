import { DeveloperError, type HookAddOptions, type HookTransport, testResets } from '@leyyo/core';
import { COLUMNAR_DEFAULT_NAME, type ColumnarBase } from './base.ts';
import { columnarHooks, type ColumnarHook } from './hooks.ts';

/**
 * A class of columnar connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface ColumnarBaseClass<D extends ColumnarBase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The columnar connections of the process, by name. */
export interface ColumnarPool {
  /**
   * The connection of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.columnar.not-found` when there is none.
   */
  get(name?: string): ColumnarBase;
  /**
   * The connection of the name, typed by its class (`main` when no name is given).
   * @throws {DeveloperError} `leyyo.columnar.not-found` when there is none, `leyyo.columnar.wrong-class`
   * when it is of another class.
   */
  get<D extends ColumnarBase>(cls: ColumnarBaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): ColumnarBase | undefined;
  /** Every connection, in the order they were attached. */
  list(): ColumnarBase[];
  /**
   * Attaches a hook (`docs/hooks.md` of leyyo/common-mono): a `ColumnarHook`, or a transport whose
   * `send` takes `columnar.opened` and `columnar.closed`. Every hook gets every event; secrets of
   * the driver's config go out as digests made with `options.digestKey`, else they are left out.
   * It reaches every connection without hooks of its own (`.hook(...)` of its setup); with
   * `options.override` also those, and their own hooks are skipped then. Only the application
   * attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(hook: ColumnarHook | HookTransport, options?: HookAddOptions): void;
  /** Only for tests: forgets every connection, setup and hook without closing them. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: ColumnarPoolLeyyo;
}

/**
 * The members of `ColumnarPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
interface ColumnarPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;

  /** Forgets a setup that was built outside the pool (`ColumnarSetup.$leyyo.build()`). */
  untrack(setup: object): void;

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.columnar.duplicate-name`.
   */
  add(setup: object, database: ColumnarBase): void;

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  verify(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class ColumnarPoolImpl implements ColumnarPool {
  private _view: ColumnarPoolLeyyo | undefined;

  /**
   * Members only leyyo packages use.
   * @internal
   */
  get $leyyo(): ColumnarPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      untrack: (setup) => {
        this._untrack(setup);
      },
      add: (setup, database) => {
        this._add(setup, database);
      },
      verify: () => {
        this._verify();
      },
    };
    return this._view;
  }

  private readonly _databases = new Map<string, ColumnarBase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): ColumnarBase;
  /** The connection of the name, typed by its class. */
  get<D extends ColumnarBase>(cls: ColumnarBaseClass<D>, name?: string): D;
  get<D extends ColumnarBase>(
    clsOrName?: string | ColumnarBaseClass<D>,
    name?: string,
  ): ColumnarBase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? COLUMNAR_DEFAULT_NAME;
    const found = this._databases.get(given);
    if (found === undefined) {
      throw new DeveloperError('leyyo.columnar.not-found', 'No columnar connection of this name', {
        name: given,
        hint: 'columnars.get(...) finds only the connections of the setups created in the process; the default name is main.',
        fix: `Create the setup before reading it, e.g. ColumnarClickhouse.named('${given}').configure(...), or ask for the name of a setup that exists.\nUse columnars.find('${given}') when the connection is optional.`,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.columnar.wrong-class',
        'The columnar connection of this name is of another class',
        {
          name: given,
          expected: cls.name,
          actual: found.constructor.name,
          hint: 'columnars.get(Class, name) checks that the connection of the name is of that class (or a subclass).',
          fix: `Ask for the class the "${given}" connection was created with, columnars.get(${found.constructor.name}, '${given}'), or for the name of a ${cls.name} connection.\nUse columnars.get('${given}') when the base API is enough.`,
        },
      );
    }
    return found;
  }

  find(name = COLUMNAR_DEFAULT_NAME): ColumnarBase | undefined {
    return this._databases.get(name);
  }

  list(): ColumnarBase[] {
    return [...this._databases.values()];
  }

  hook(hook: ColumnarHook | HookTransport, options?: HookAddOptions): void {
    columnarHooks.add(hook, options);
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
    columnarHooks.$testReset();
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`ColumnarSetup.$leyyo.build()`). */
  private _untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.columnar.duplicate-name`.
   */
  private _add(setup: object, database: ColumnarBase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.columnar.duplicate-name',
        'A columnar connection of this name is already attached',
        {
          name: database.name,
          hint: 'A connection name is unique in the process; columnars.get(name) and @InjectColumnar(name) find one connection by it.',
          fix: `Give each setup its own name, e.g. ColumnarClickhouse.named('${database.name}') once and ColumnarClickhouse.named('other-name') for the second connection.`,
        },
      );
    }
    this._databases.set(database.name, database);
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  private _verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

/** The columnar connections of the process: `columnars.get('reports')`. */
export const columnars: ColumnarPool = new ColumnarPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.columnar.columnars', () => {
  columnars.$testReset();
});
