import {
  BaseError,
  config,
  type ConnectionDirection,
  connections,
  DeveloperError,
  logger,
  networkErrors,
  sourceHookTool,
  sourceSettings,
  type HookSet,
  type SourceSettings,
} from '@leyyo/core';
import { ColumnarAuthenticationError } from './errors/columnar-authentication.error.ts';
import { ColumnarConflictError } from './errors/columnar-conflict.error.ts';
import { ColumnarDatabaseError } from './errors/columnar-database.error.ts';
import { ColumnarQueryError } from './errors/columnar-query.error.ts';
import { ColumnarQuotaError } from './errors/columnar-quota.error.ts';
import { ColumnarTimeoutError } from './errors/columnar-timeout.error.ts';
import { ColumnarUnavailableError } from './errors/columnar-unavailable.error.ts';
import { ColumnarConfig } from './config/columnar.config.ts';
import { columnarHooks, type ColumnarHook } from './hooks.ts';
import { columnarMetrics, type ColumnarOperation } from './metrics.ts';
import { columnarLimits } from './limits.ts';
import type { ColumnarConnectionScope } from './columnar-connection-scope.ts';
import { FQN } from './leyyo/namespace.ts';

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type ColumnarErrorClass =
  | typeof ColumnarUnavailableError
  | typeof ColumnarAuthenticationError
  | typeof ColumnarTimeoutError
  | typeof ColumnarQuotaError
  | typeof ColumnarConflictError
  | typeof ColumnarQueryError
  | typeof ColumnarDatabaseError;

/**
 * The parameters of a statement, written as the database writes them: an array for positional
 * ones (`?`, `$1`), an object for named ones (`{name:Type}`, `@name`, `$name`).
 */
export type ColumnarParams = readonly unknown[] | Readonly<Record<string, unknown>>;

/** A row given to `insert`: column names and their values. */
export type ColumnarRow = Readonly<Record<string, unknown>>;

/** What `execute` gives back, the same for every driver. */
export interface ColumnarResult<R = Record<string, unknown>> {
  /**
   * The rows as the library gives them; empty for a statement that returns none. Every driver
   * gives 64-bit and wider integers (`BIGINT`, `INT64`, `HUGEINT`, `Int64`) as strings, never as
   * `bigint` or as a number that loses digits, so a row is plain JSON; narrower ones are numbers.
   * @see IEEE 754
   */
  readonly rows: R[];
  /** The rows inserted, updated or deleted, only where the database tells it. */
  readonly affected?: number;
}

/** The name of a columnar connection created without one. */
export const COLUMNAR_DEFAULT_NAME = 'main';

/**
 * The default limits of a columnar connection. They are ceilings that only stop a caller from
 * waiting or reading without end; they are far above what normal work takes. Each one is a field
 * of the driver's options and config, and `0` turns it off.
 */
export const COLUMNAR_LIMIT_DEFAULTS: Readonly<{
  /**
   * How long a statement may run (`queryTimeoutMs`): 5 minutes, for the drivers whose database or
   * library has no bound of its own (Snowflake, Databricks, BigQuery, ClickHouse, DuckDB).
   */
  queryTimeoutMs: number;
  /** The most bytes of an HTTP answer a driver reads whole (`maxResponseBytes`): 64 MiB. */
  maxResponseBytes: number;
  /**
   * How long stopping a timed-out statement on the server may take (`cancelTimeoutMs`): 5 s, for
   * the drivers that stop it with a call of their own (ClickHouse, Druid, Redshift's Data API).
   */
  cancelTimeoutMs: number;
}> = {
  queryTimeoutMs: 300_000,
  maxResponseBytes: 64 * 1024 * 1024,
  cancelTimeoutMs: 5_000,
};

/** The options every driver shares; a driver's options extend them. */
export interface ColumnarOptions {
  /**
   * How long a statement may run; the driver stops it after that. Where the database or library
   * has no bound of its own, `COLUMNAR_LIMIT_DEFAULTS.queryTimeoutMs` (5 minutes) when missing; no
   * limit with `0`. Each driver's README says which default applies.
   */
  readonly queryTimeoutMs?: number | undefined;
  /**
   * The most bytes of an answer the drivers over HTTP (Druid, Pinot) read whole; a larger one
   * fails with `ColumnarQueryError`. `COLUMNAR_LIMIT_DEFAULTS.maxResponseBytes` (64 MiB) when
   * missing, no limit with `0`.
   */
  readonly maxResponseBytes?: number | undefined;
  /**
   * How long stopping a statement on the server may take, after the client gave up on it: the
   * drivers whose server would go on working (ClickHouse, Druid, Redshift's Data API) send a
   * cancel of their own then, without the caller waiting for it.
   * `COLUMNAR_LIMIT_DEFAULTS.cancelTimeoutMs` (5 s) when missing, no limit with `0`.
   */
  readonly cancelTimeoutMs?: number | undefined;
  /**
   * Whether the connection opens at start. Off by default (on for DuckDB in memory): a columnar
   * database only takes the application's calls, so it opens on its first call (a statement, an
   * insert, a record, a ping), where the driver loads its library and makes its client, and a
   * wrong secret shows there. Its config is still read and checked at start. `COLUMNAR_EAGER`
   * wins over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * How long the client of the connection lives: `process` (default), one client for the process;
   * `request`, one client per request, only on a driver that runs per request
   * (`connectionScopes`), else a developer error (`leyyo.columnar.unsupported-scope`). Given in
   * code only: no driver config reads it, as it follows the runtime, not the deployment.
   * It never opens at start: with `eager: true` or `COLUMNAR_EAGER=true` the request scope is a
   * developer error (`leyyo.columnar.eager-request`).
   */
  readonly connectionScope?: ColumnarConnectionScope | undefined;
}

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type ColumnarSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface ColumnarBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `COLUMNAR_EAGER`, else its own `eager`, else the
   * driver's default (`defaultEager`, `eagerOf`); never with the request scope. Reads its options
   * (after the config load).
   */
  isEager(): boolean;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly ColumnarConnectionScope[] = Object.freeze(['process']);

const log = logger.named(FQN.of('ColumnarBase'));

/** The text of a JSON number that is an integer: no fraction, no exponent. */
const INTEGER_TEXT = /^-?\d+$/;

/** Statements that only read, run again on a new session when theirs is lost. */
const READ_STATEMENT = /^(?:\(\s*)*(?:SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;

/**
 * `INTO` outside quotes: a `SELECT ... INTO new_table` writes a table, so it is never run again.
 * (`CREATE TABLE ... AS SELECT` and `WITH ...` never match `READ_STATEMENT`.)
 */
const INTO = /\bINTO\b/i;

/** Quoted texts and names (`'...'`, `"..."`, `` `...` ``), left out before looking for `INTO`. */
const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`/g;

/** Comments in front of a statement: `-- ...` lines and `/* ... *\/` blocks. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/** The error classes of the package; an error of them is never mapped again. */
const OWN_ERRORS: readonly ColumnarErrorClass[] = [
  ColumnarUnavailableError,
  ColumnarAuthenticationError,
  ColumnarTimeoutError,
  ColumnarQuotaError,
  ColumnarConflictError,
  ColumnarQueryError,
  ColumnarDatabaseError,
];

/**
 * A named connection to a columnar database. Drivers extend it; it opens on its first call (at
 * bootstrap when it is eager) and the lifecycle closes it at shutdown.
 */
export abstract class ColumnarBase<
  N = unknown,
  O extends ColumnarOptions = ColumnarOptions,
  C extends object = O,
> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its server: `outbound` for a columnar database (it only takes the
   * application's calls; nothing inbound is mounted on it). Read by `ColumnarHost` to decide when
   * the connection opens (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'outbound';

  /**
   * Whether a connection of the driver opens at start when neither its own `eager` (option or
   * key) nor `COLUMNAR_EAGER` says: off, so it opens on its first call. A driver whose connections
   * should open at start in some setups (DuckDB in memory) overrides `eagerOf`.
   */
  static defaultEager = false;

  /** The name of the connection, unique among the columnar connections of the process. */
  readonly name: string;
  /** The driver, e.g. `clickhouse`. */
  readonly tech: string;
  private readonly _columnarSettings: ColumnarSettings<O, C>;
  private readonly _columnarLibrary: unknown;
  /** The connection's own hooks, from `.hook(...)` of its setup. */
  private readonly _columnarHooks: HookSet<ColumnarHook> | undefined;
  private _columnarResolved: O | undefined;
  private _columnarLeyyo: ColumnarBaseLeyyo<O> | undefined;
  private _native: N | undefined;
  /** The open in flight, so a second `connect` shares it and `close` waits for it. */
  private _connecting: Promise<void> | undefined;
  /** The client whose table of records is prepared. */
  private _recordsReady: N | undefined;
  /** When the connection opened, epoch milliseconds, for the `closed` hook. */
  private _columnarOpenedAt = 0;

  /**
   * Takes the driver, the name, where the settings come from, what `.native(...)` gave and the
   * hooks `.hook(...)` gave.
   * @throws {DeveloperError} `leyyo.columnar.invalid-name`, `leyyo.columnar.unsupported-scope`,
   * `leyyo.columnar.eager-request`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: ColumnarSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<ColumnarHook>,
  ) {
    const given = name ?? COLUMNAR_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.columnar.invalid-name',
        'A columnar connection name is kebab-case',
        {
          name: given,
          hint: 'A connection name is part of config keys (COLUMNAR_{DRIVER}_{NAME}_*), labels and lookups; kebab-case keeps it one form everywhere.',
          fix: "Give the setup a kebab-case name, e.g. ColumnarClickhouse.named('events-archive').",
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._columnarSettings = settings;
    this._columnarLibrary = library;
    this._columnarHooks = hooks;
    // Options given in code are checked at attach; a config section checks itself at its load.
    if ('options' in settings) {
      columnarLimits.check(settings.options);
      this._checkScope(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): ColumnarBaseLeyyo<O> {
    this._columnarLeyyo ??= {
      options: () => this.resolved(),
      library: this._columnarLibrary,
      isEager: () =>
        !this._isPerRequest(this._areaSettings()?.eager) &&
        (this._areaSettings()?.eager ?? this.eagerOf(this.resolved())),
    };
    return this._columnarLeyyo;
  }

  /** What the driver does with its server: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /**
   * Whether the connection opens at start when `COLUMNAR_EAGER` does not say: its own `eager`,
   * else the driver's `static defaultEager`. A driver whose connections should open at start in
   * some setups (DuckDB in memory) overrides it.
   */
  protected eagerOf(options: O): boolean {
    return options.eager ?? (this.constructor as { defaultEager?: boolean }).defaultEager === true;
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they open, never in their constructor.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`,
   * `leyyo.columnar.unsupported-scope`, `leyyo.columnar.eager-request`.
   */
  protected resolved(): O {
    if (this._columnarResolved === undefined) {
      const read = sourceSettings.read(this._columnarSettings, {
        area: 'columnar',
        name: this.name,
      });
      if ('options' in read) {
        this._columnarResolved = read.options;
      } else {
        // Checked once more after `toOptions`: a driver may turn the config's values.
        const options = this.toOptions(read.config);
        columnarLimits.check(options);
        // Options in code were checked at attach; a driver may turn the config's values.
        this._checkScope(options);
        this._columnarResolved = options;
      }
    }
    return this._columnarResolved;
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` with the request scope.
   * @throws {DeveloperError} `leyyo.columnar.unsupported-scope`, `leyyo.columnar.eager-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && options.eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.columnar.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): ColumnarConnectionScope {
    return options.connectionScope ?? 'process';
  }

  /**
   * Whether the connection has the request scope, so nothing opens it at start: its client opens
   * per request.
   * @throws {DeveloperError} `leyyo.columnar.eager-request` when `COLUMNAR_EAGER` (`area`) turns it
   * on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this.resolved()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('COLUMNAR_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a connection with the request scope at start.
   * @throws {DeveloperError} `leyyo.columnar.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.columnar.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the connection cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" connection (or set it false) and unset COLUMNAR_EAGER and COLUMNAR_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  /** Whether `code` is an error code of a Node.js socket that could not connect or broke. */
  protected isNetworkCode(code: unknown): boolean {
    return typeof code === 'string' && networkErrors.codes.has(code);
  }

  /**
   * Reads a JSON body whole and parses it without losing a digit: an integer that a number cannot
   * hold exactly (beyond 2^53) comes as its text, a string; every other value as `JSON.parse` gives
   * it. For the drivers over HTTP whose database writes 64-bit integers as plain JSON numbers; they
   * turn the values of the 64-bit columns into strings (`ColumnarResult`). `undefined` when empty.
   * The body is read up to `maxResponseBytes` (64 MiB by default); a larger one fails.
   * @see IEEE 754
   * @throws {ColumnarQueryError} when the body is larger than `maxResponseBytes`.
   */
  protected async readJson(body: AsyncIterable<Uint8Array>, op = 'execute'): Promise<unknown> {
    const given = this.resolved().maxResponseBytes ?? COLUMNAR_LIMIT_DEFAULTS.maxResponseBytes;
    const max = given > 0 ? given : Infinity;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > max) {
        // Leaving the loop ends the body, so the rest is never read.
        throw new ColumnarQueryError({
          connection: this.name,
          driver: this.tech,
          op,
          maxResponseBytes: max,
        });
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '') {
      return undefined;
    }
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' &&
      !Number.isSafeInteger(value) &&
      context?.source !== undefined &&
      INTEGER_TEXT.test(context.source)
        ? context.source
        : value,
    );
  }

  /**
   * Warns once for each of `keys` that `.native(...)` sets too: the options win over it
   * (`dsr.4.3`). `path` names a nested part in the warning (`pool.`).
   */
  protected warnOverridden(library: object, keys: readonly string[], path = ''): void {
    for (const key of keys) {
      if ((library as Record<string, unknown>)[key] !== undefined) {
        log.warn('an option of .native(...) is overridden by the options', {
          option: `${path}${key}`,
          database: this.name,
          driver: this.tech,
        });
      }
    }
  }

  /** How long a statement may run, from the options; no limit when missing. */
  protected get queryTimeoutMs(): number | undefined {
    return this.resolved().queryTimeoutMs;
  }

  /**
   * How long a statement may run, for the drivers whose database or library has no bound of its
   * own: `queryTimeoutMs` of the options, `COLUMNAR_LIMIT_DEFAULTS.queryTimeoutMs` when missing,
   * `undefined` (no limit) when `0` (`dsr.10.3`).
   */
  protected get queryLimitMs(): number | undefined {
    const given = this.resolved().queryTimeoutMs ?? COLUMNAR_LIMIT_DEFAULTS.queryTimeoutMs;
    return given > 0 ? given : undefined;
  }

  /**
   * How long stopping a timed-out statement on the server may take: `cancelTimeoutMs` of the
   * options, `COLUMNAR_LIMIT_DEFAULTS.cancelTimeoutMs` (5 s) when missing, `undefined` (no limit)
   * when `0` (`dsr.10.3`).
   */
  protected get cancelLimitMs(): number | undefined {
    const given = this.resolved().cancelTimeoutMs ?? COLUMNAR_LIMIT_DEFAULTS.cancelTimeoutMs;
    return given > 0 ? given : undefined;
  }

  /**
   * Logs a cancel of a timed-out statement that failed, as a warning: the statement may still run
   * on the server. The caller's error stays as it was; a cancel never throws.
   */
  protected warnNotStopped(e: unknown, params: Readonly<Record<string, unknown>>): void {
    log.warn('A timed-out statement could not be stopped on the server', e, {
      database: this.name,
      driver: this.tech,
      ...params,
    });
  }

  /** Whether statements take parameters; a driver whose database has none sets `false`. */
  readonly hasParams: boolean = true;

  /**
   * Whether `insert` loads rows; a driver whose database loads them only through its own
   * ingestion (Druid, Pinot) sets `false`.
   */
  readonly hasInsert: boolean = true;

  /**
   * The table names `insert` takes: one to three dotted parts (`table`, `schema.table`,
   * `catalog.schema.table`), each `[A-Za-z_][A-Za-z0-9_$]*`. Drivers put the name into a statement,
   * so nothing else is allowed; a driver that passes the parts to an API of its own may widen it.
   */
  protected readonly tableNamePattern: RegExp =
    /^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$/;

  /**
   * The client of the driver's library, for what Leyyo does not offer. With `connectionScope`
   * `process` it is one object for the process; with `request` it may be the client of the
   * current request only: read it where it is used, never keep it in a field or across requests
   * (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.columnar.not-open` before `connect`.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.columnar.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The library client is created when the connection opens: on its first call, or at bootstrap (ColumnarHost) for an eager one; before that there is none.',
          fix: `Await connect() of the "${this.name}" connection before reading .native, read it after a call on it, or open it at start with .configure({ eager: true }) (COLUMNAR_<DRIVER>_EAGER=true, COLUMNAR_EAGER=true).\nCheck .isConnected first when it may run earlier.`,
        },
      );
    }
    return this._native;
  }

  /**
   * How long the client of the connection lives: `process` (default), one client opened once and
   * shared by every call until shutdown, so `native` is the same object for every call; `request`,
   * one client per request (an edge driver), so `native` belongs to the request that reads it and
   * is never kept beyond it. Read from the options, so after the config is loaded for a config
   * source.
   */
  get connectionScope(): ColumnarConnectionScope {
    return this._scopeOf(this.resolved());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the connection is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly ColumnarConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /**
   * Opens the connection: `ColumnarHost` calls it at bootstrap for an eager connection, else its
   * first call does, after the config is loaded. Does nothing when it is open; a second call while
   * one is in flight shares it.
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): it fails at once, so the next call opens again, and a client that opens
   * anyway is closed.
   * @throws {ColumnarUnavailableError} and the other error classes, mapped from the library's error.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    if (this._connecting !== undefined) {
      return this._joined(this._connecting, signal);
    }
    // A missing or wrong config is the config's error, never one of the database.
    this.resolved();
    const connecting = this._open(signal);
    this._connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this._connecting === connecting) {
        this._connecting = undefined;
      }
    }
  }

  /**
   * Waits for `work`, which others wait for too, no longer than `signal`: the caller gives up, the
   * work goes on.
   */
  private async _joined(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      return work;
    }
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      aborted.reject(
        new ColumnarUnavailableError({
          connection: this.name,
          driver: this.tech,
          op: 'connect',
          reason: 'aborted',
        }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    try {
      await Promise.race([work, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Opens the client, or fails as soon as `signal` aborts; a client that still opens after that is
   * closed when it arrives.
   */
  private async _openWithin(signal: AbortSignal | undefined): Promise<N> {
    if (signal === undefined) {
      return this.open();
    }
    const params = { connection: this.name, driver: this.tech, op: 'connect', reason: 'aborted' };
    if (signal.aborted) {
      throw new ColumnarUnavailableError(params);
    }
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(new ColumnarUnavailableError(params));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const opening = (async () => this.open())();
    try {
      return await Promise.race([opening, aborted.promise]);
    } catch (e) {
      if (state.isAborted) {
        // An open that fails late opened nothing; a client that fails to close is logged.
        void opening.then(
          (late) =>
            Promise.resolve()
              .then(() => this.shut(late))
              .catch((f: unknown) => {
                log.warn('a client that opened after its open was aborted failed to close', f, {
                  connection: this.name,
                  driver: this.tech,
                });
              }),
          () => undefined,
        );
      }
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Opens the client, then reports it to the hooks; `connect` keeps it in flight. */
  private async _open(signal: AbortSignal | undefined): Promise<void> {
    await this._measureOperation('connect', async () => {
      try {
        this._native = await this._openWithin(signal);
      } catch (e) {
        throw this.mapError(e, 'connect');
      }
    });
    this._columnarOpenedAt = Date.now();
    sourceHookTool.opened(columnarHooks, {
      area: 'columnar',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._columnarSettings,
      options: this.resolved(),
      library: this._columnarLibrary,
      own: this._columnarHooks,
    });
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. An
   * open still in flight is waited for and its client closed, so none is left behind.
   * @throws {ColumnarDatabaseError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    if (this._connecting !== undefined) {
      // Its failure belongs to the caller of `connect`; there is nothing to close then.
      await this._connecting.catch(() => undefined);
    }
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    // Of this client: a connect during the close sets the time of its own.
    const openedAt = this._columnarOpenedAt;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(columnarHooks, {
        area: 'columnar',
        tech: this.tech,
        name: this.name,
        openedAt,
        own: this._columnarHooks,
      });
    }
  }

  /**
   * Runs one statement with its parameters and waits for its result.
   * @throws {ColumnarUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   * @throws {DeveloperError} `leyyo.columnar.no-params` when the database takes no parameters.
   */
  async execute<R = Record<string, unknown>>(
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    return this._measureOperation('execute', () =>
      this._executeStatement<R>(sql, params, 'execute'),
    );
  }

  /**
   * Loads rows into a table in one go, the bulk path of the database; nothing for no rows.
   * @throws {ColumnarUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   * @throws {DeveloperError} `leyyo.columnar.no-insert` when the database loads rows only through
   * its own ingestion, `leyyo.columnar.invalid-table` for a table name that does not match
   * `tableNamePattern`.
   */
  insert(table: string, rows: readonly ColumnarRow[]): Promise<void> {
    return this._measureOperation('insert', () => this._insertRows(table, rows));
  }

  /**
   * The health check of the database: runs `pingSql`, measured as `ping`, not as `execute`.
   * @throws {ColumnarUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    await this._measureOperation('ping', () =>
      this._executeStatement(this.pingSql, undefined, 'ping'),
    );
  }

  /** The statement of `ping`; `SELECT 1` by default, a driver whose SQL needs more changes it. */
  protected readonly pingSql: string = 'SELECT 1';

  /**
   * The value of a record: a small keyed text the driver keeps in a table of its own
   * (`leyyo_columnar_records`), for leases and locks across processes (`@leyyo/columnar-migrate`);
   * `undefined` when there is none.
   * @throws {DeveloperError} `leyyo.columnar.invalid-record-key`,
   * `leyyo.columnar.no-compare-and-set` for a database that cannot write a record atomically
   * (Druid, Pinot).
   * @throws {ColumnarUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  getRecord(key: string): Promise<string | undefined> {
    return this._measureOperation('get-record', async () => {
      this._checkRecordKey(key);
      const records = await this._recordNative('get-record');
      try {
        return await records.read(records.native, key);
      } catch (e) {
        throw this.mapError(e, 'get-record');
      }
    });
  }

  /**
   * Writes a record only while it holds `expected` (`undefined`: while it is missing), atomically:
   * two processes that read the same value never both write. `next` `undefined` removes it. A
   * conflict of the database (another writer at the same time, `ColumnarConflictError`) is
   * `false`, as a value that differs is.
   * @returns Whether it was written.
   * @throws {DeveloperError} `leyyo.columnar.invalid-record-key`,
   * `leyyo.columnar.no-compare-and-set`.
   * @throws {ColumnarUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  setRecordIf(
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    return this._measureOperation('set-record', async () => {
      this._checkRecordKey(key);
      const records = await this._recordNative('set-record');
      try {
        return await records.write(records.native, key, expected, next);
      } catch (e) {
        const error = this.mapError(e, 'set-record');
        if (error instanceof ColumnarConflictError) {
          // Another writer of the record at the same time: the value is not ours to write.
          return false;
        }
        throw error;
      }
    });
  }

  /**
   * The open client, with the table of the records prepared once per client.
   * @throws {DeveloperError} `leyyo.columnar.no-compare-and-set`.
   * @throws {ColumnarUnavailableError} when the connection is not open.
   */
  private async _recordNative(op: ColumnarOperation): Promise<{
    native: N;
    read: NonNullable<ColumnarBase<N, O, C>['readRecord']>;
    write: NonNullable<ColumnarBase<N, O, C>['writeRecordIf']>;
  }> {
    const read = this.readRecord?.bind(this);
    const write = this.writeRecordIf?.bind(this);
    if (read === undefined || write === undefined) {
      throw new DeveloperError(
        'leyyo.columnar.no-compare-and-set',
        `${this.tech} (${this.name}) cannot write a record atomically`,
        {
          connection: this.name,
          driver: this.tech,
          hint: `${this.tech} has no update or conditional write over its query API, so two processes could both take the same lease.`,
          fix: 'Keep leases and migrations of this database elsewhere: its tables come from its own ingestion specs and table configs, deployed with the application.',
        },
      );
    }
    const native = this._openNative(op);
    if (this._recordsReady !== native) {
      try {
        await this.prepareRecords?.(native);
      } catch (e) {
        throw this.mapError(e, op);
      }
      this._recordsReady = native;
    }
    return { native, read, write };
  }

  /**
   * A record key: letters, digits and `:._-`, at most 200 characters.
   * @throws {DeveloperError} `leyyo.columnar.invalid-record-key`.
   */
  private _checkRecordKey(key: string): void {
    if (!/^[A-Za-z0-9:._-]{1,200}$/.test(key)) {
      throw new DeveloperError('leyyo.columnar.invalid-record-key', `Invalid record key: ${key}`, {
        connection: this.name,
        driver: this.tech,
        key,
        hint: 'A record key is a value of a key column in every database, kept plain so it reads the same in every dialect: letters, digits and :._- only.',
        fix: "Give a key such as 'lease:migrate' or 'history'.",
      });
    }
  }

  /** Loads rows: the work of `insert`. */
  private async _insertRows(table: string, rows: readonly ColumnarRow[]): Promise<void> {
    if (!this.hasInsert) {
      throw new DeveloperError(
        'leyyo.columnar.no-insert',
        'This columnar database loads rows only through its own ingestion',
        {
          connection: this.name,
          driver: this.tech,
          hint: `${this.tech} has no insert statement over its query API; it loads rows through its own ingestion (hasInsert is false).`,
          fix: `Load the rows of the "${this.name}" connection through the database's ingestion (a batch or streaming ingestion task), and use execute(...) only to query them.\nCheck .hasInsert in code that runs on several databases.`,
        },
      );
    }
    if (!this.tableNamePattern.test(table)) {
      throw new DeveloperError(
        'leyyo.columnar.invalid-table',
        'A table name of insert is not a plain, optionally dotted, identifier',
        {
          connection: this.name,
          driver: this.tech,
          table,
          hint: 'insert(...) puts the table name into a statement of the database; a name with other characters (quotes, spaces, semicolons) could change that statement.',
          fix: `Pass the table as table, schema.table or catalog.schema.table, each part [A-Za-z_][A-Za-z0-9_$]*, without quotes: insert('analytics.events', rows) on the "${this.name}" connection.\nNever build the table name from user input.`,
        },
      );
    }
    const native = this._openNative('insert');
    if (rows.length === 0) {
      return;
    }
    try {
      await this.append(native, table, rows);
    } catch (e) {
      if (this.isSessionLost(e)) {
        // A new session for the next call; an insert is never run twice.
        await this._renewSession(native, 'insert');
      }
      throw this.mapError(e, 'insert');
    }
  }

  /** Runs one statement: the work of `execute` and `ping`. */
  private async _executeStatement<R>(
    sql: string,
    params: ColumnarParams | undefined,
    op: ColumnarOperation,
  ): Promise<ColumnarResult<R>> {
    if (params !== undefined && !this.hasParams) {
      throw new DeveloperError(
        'leyyo.columnar.no-params',
        'This columnar database takes no parameters; write the values into the statement',
        {
          connection: this.name,
          driver: this.tech,
          hint: `${this.tech} has no bound parameters in its query API (hasParams is false), so a statement cannot carry them.`,
          fix: `Call execute(sql) without params on the "${this.name}" connection and write the values into the statement, quoted and escaped by your code.\nCheck .hasParams in code that runs on several databases.`,
        },
      );
    }
    const native = this._openNative(op);
    try {
      return await this.run<R>(native, sql, params);
    } catch (e) {
      if (!this.isSessionLost(e)) {
        throw this.mapError(e, op);
      }
      const renewed = await this._renewSession(native, op);
      // Only a read runs again: a write may have been applied before the session was lost.
      if (renewed === undefined || !this._isRead(sql)) {
        throw this.mapError(e, op);
      }
      try {
        return await this.run<R>(renewed, sql, params);
      } catch (again) {
        throw this.mapError(again, op);
      }
    }
  }

  /** Whether a statement only reads, so it may run again: no `SELECT ... INTO` (a write). */
  private _isRead(sql: string): boolean {
    const statement = sql.replace(LEADING_COMMENTS, '');
    return READ_STATEMENT.test(statement) && !INTO.test(statement.replace(QUOTED, ''));
  }

  /**
   * Opens a new client in place of one whose session is lost, once for every call that saw it
   * lost; `connect` and `close` wait for it like for an open. When the new one cannot open, the
   * lost client stays, so the next call tries again.
   * @returns the client to use, `undefined` when there is none (closed, or the renewal failed).
   */
  private async _renewSession(lost: N, op: ColumnarOperation): Promise<N | undefined> {
    if (this._native === lost) {
      this._native = undefined;
      const renewing = (async (): Promise<void> => {
        await this.shut(lost).catch(() => undefined);
        try {
          this._native = await this.open();
        } catch (e) {
          this._native = lost;
          log.warn(
            'A lost session of a columnar connection could not be renewed',
            this.mapError(e, op),
            { database: this.name, driver: this.tech, op },
          );
        }
      })();
      this._connecting = renewing;
      try {
        await renewing;
      } finally {
        if (this._connecting === renewing) {
          this._connecting = undefined;
        }
      }
      return this._native === lost ? undefined : this._native;
    }
    if (this._connecting !== undefined) {
      await this._connecting.catch(() => undefined);
    }
    return this._native;
  }

  /**
   * Opens a connection left for its first call, through its entry in `connections` of
   * `@leyyo/core` (`ensureOpen`): concurrent first calls share one open, and an optional one known
   * to be down fails at once. Does nothing when it is open, or when no host registered it (the
   * operation then fails with `ColumnarUnavailableError`).
   * @throws {BaseError} what the open throws, or `ColumnarUnavailableError` once the host stopped.
   */
  protected async openOnFirstUse(): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    await connections.find('columnar', this.name)?.ensureOpen();
  }

  /** `COLUMNAR_EAGER`, once the config is loaded. */
  private _areaSettings(): ColumnarConfig | undefined {
    return config.isLoaded ? config.get(ColumnarConfig) : undefined;
  }

  /**
   * Runs an operation and measures it for `columnarMetrics`: its count by result and its duration.
   * The labels are the connection and the operation, never the statement or its values.
   */
  private async _measureOperation<T>(op: ColumnarOperation, work: () => Promise<T>): Promise<T> {
    // The state of an optional connection: down, its operations fail at once (not the ping, which
    // tells whether it is back, nor the open of the host).
    const connection = op === 'connect' ? undefined : connections.find('columnar', this.name);
    if (op !== 'ping') {
      connection?.assertUp();
    }
    const startedAt = performance.now();
    try {
      if (op !== 'connect') {
        await this.openOnFirstUse();
      }
      const result = await work();
      columnarMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      connection?.report();
      return result;
    } catch (e) {
      connection?.report(e);
      columnarMetrics.measured(this.name, op, 'error', (performance.now() - startedAt) / 1000);
      throw e;
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the package and an error of the platform that the
   * driver does not map (a `DeveloperError`) come back as they are; the driver maps those of the
   * platform's own clients (the HTTP errors of `@leyyo/http`).
   */
  mapError(e: unknown, op = 'execute'): BaseError {
    if (OWN_ERRORS.some((c) => e instanceof c)) {
      return e as BaseError;
    }
    const cls = this.errorClassOf(e);
    if (cls !== undefined) {
      return cls.from(e, { connection: this.name, driver: this.tech, op });
    }
    return e instanceof BaseError
      ? e
      : ColumnarDatabaseError.from(e, { connection: this.name, driver: this.tech, op });
  }

  /**
   * Creates the client of the library and checks that the database answers. A driver loads its
   * library here (`await import(...)`, types with `import type`), so an application whose
   * connection never opens never loads it.
   */
  protected abstract open(): Promise<N>;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Runs one statement. */
  protected abstract run<R>(
    native: N,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>>;
  /** Loads rows into a table; never called with no rows. */
  protected abstract append(native: N, table: string, rows: readonly ColumnarRow[]): Promise<void>;
  /** The error class of a library error; `undefined` for `ColumnarDatabaseError`. */
  protected abstract errorClassOf(e: unknown): ColumnarErrorClass | undefined;

  /**
   * Whether an error of the library says the session of the client is gone (expired, ended by the
   * server), so only a new client helps; never by default. For such an error the base opens a new
   * client once and runs the statement again when it reads (`SELECT`, `SHOW`, `DESCRIBE`,
   * `EXPLAIN`); a write or an insert fails with the mapped error, the next call uses the new one.
   */
  protected readonly isSessionLost: (e: unknown) => boolean = () => false;

  /**
   * Creates the table of the records when it is missing (`leyyo_columnar_records`); once per client, before
   * the first record is read or written. Optional.
   */
  protected prepareRecords?(native: N): Promise<void>;
  /**
   * The value of a record, `undefined` when there is none. A driver without it (and without
   * `writeRecordIf`) has no records: the base throws `leyyo.columnar.no-compare-and-set`.
   */
  protected readRecord?(native: N, key: string): Promise<string | undefined>;
  /**
   * Writes a record only while it holds `expected` (`undefined`: missing), atomically; `next`
   * `undefined` removes it. A conflict of the database may throw: the base turns a
   * `ColumnarConflictError` into `false`.
   */
  protected writeRecordIf?(
    native: N,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean>;

  /**
   * The native client of an open connection.
   * @throws {ColumnarUnavailableError} when it is not open.
   */
  private _openNative(op: string): N {
    if (this._native === undefined) {
      throw new ColumnarUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    return this._native;
  }
}
