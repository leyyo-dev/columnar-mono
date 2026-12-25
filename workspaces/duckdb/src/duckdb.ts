import { logger, timeLimits, type HookSet } from '@leyyo/core';
// Types only: the library is loaded when the connection opens (`open`).
import type * as DuckdbApi from '@duckdb/node-api';
import type {
  DuckDBAppender,
  DuckDBConnection,
  DuckDBInstance,
  DuckDBType,
  DuckDBValue,
} from '@duckdb/node-api';
import {
  ColumnarAuthenticationError,
  ColumnarBase,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarSetup,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  type ColumnarErrorClass,
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
  type ColumnarSettings,
  type ColumnarHook,
} from '@leyyo/columnar';
import { ColumnarDuckdbConfig, type ColumnarDuckdbOptions } from './config/duckdb.config.ts';

/**
 * The library's own options of `.native(...)`: the configuration of DuckDB (`threads`,
 * `memory_limit`, ...). `access_mode` comes from `isReadOnly` of the options when it is given.
 */
export type ColumnarDuckdbNative = Readonly<Record<string, string>>;

/**
 * The setup of `ColumnarDuckdb`: `.configure(...)`, `.native(...)` with the configuration of
 * DuckDB, `.attach()`.
 */
export class ColumnarDuckdbSetup extends ColumnarSetup<
  ColumnarDuckdb,
  ColumnarDuckdbOptions,
  ColumnarDuckdbOptions,
  ColumnarDuckdbNative
> {}

const log = logger.named('leyyo.columnar.ColumnarDuckdb');

/** The error types of DuckDB, the start of its messages (`Parser Error: ...`). */
const TYPES: Readonly<Record<string, ColumnarErrorClass>> = {
  Parser: ColumnarQueryError,
  Binder: ColumnarQueryError,
  Catalog: ColumnarQueryError,
  Conversion: ColumnarQueryError,
  'Invalid Input': ColumnarQueryError,
  'Type Mismatch': ColumnarQueryError,
  'Mismatch Type': ColumnarQueryError,
  'Not implemented': ColumnarQueryError,
  // A columnar database has no constraint class: a broken key is a wrong statement.
  Constraint: ColumnarQueryError,
  'Out of Memory': ColumnarQuotaError,
  IO: ColumnarUnavailableError,
  INTERRUPT: ColumnarTimeoutError,
  Permission: ColumnarAuthenticationError,
};

const TYPE = /^([A-Za-z ]+?) Error: /;

/** How long a close waits for the calls under way before it interrupts them. */
const CLOSE_WAIT_MS = 2000;
/** How often a close interrupts again: an interrupt between two statements of a call stops none. */
const INTERRUPT_EVERY_MS = 50;

/** Messages of the JavaScript side of the library, for values it cannot convert. */
/** A date and time with no offset (`2026-12-14T10:00:00`, `2026-12-14 10:00`): read as UTC. */
const TIME_WITHOUT_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

const VALUE_MESSAGES = [/^input is not /i, /could not be found/i];

/** What the driver keeps of one connection. */
interface ConnectionState {
  /** The database of the connection, closed with it. */
  readonly instance: DuckDBInstance | undefined;
  /** The calls of the connection, one after another (`_serial`). */
  queue: Promise<unknown>;
  /** Whether a close stopped it: its calls run no more. */
  isStopped: boolean;
}

/**
 * A DuckDB database in a file or in memory, inside the process:
 * `ColumnarDuckdb.create().configure(COLUMNAR_DUCKDB_CONFIG).attach()` reads `COLUMNAR_DUCKDB_*`,
 * `.configure({ file: ':memory:' })` takes the options. Parameters are `?` or `$1` (an array) or
 * `$name` (an object); `insert` goes through DuckDB's appender and refuses a key that is no column
 * of the table. 64-bit and larger integers come back as strings. Statements run one after another
 * on one connection; one over `queryTimeoutMs` is stopped in the engine by the connection's
 * `interrupt()`, so no work goes on after its timeout.
 */
export class ColumnarDuckdb extends ColumnarBase<DuckDBConnection, ColumnarDuckdbOptions> {
  private readonly _library: ColumnarDuckdbNative;
  /** `@duckdb/node-api`, loaded by `open`; the code that runs on an open connection reads it. */
  private _api: typeof DuckdbApi | undefined;
  /** The type ids of the columns `_timeValueOf` fills, made once the library is loaded. */
  private _timeIds: ReadonlySet<number> | undefined;
  /**
   * What belongs to each connection it opened: a connect during a close, or an open that ends after
   * its caller gave up, has a database and a queue of its own.
   */
  private readonly _states = new WeakMap<DuckDBConnection, ConnectionState>();

  /** The setup of a DuckDB database. */
  static create(name?: string): ColumnarDuckdbSetup {
    return new ColumnarDuckdbSetup(
      name,
      (settings, n, library, hooks) => new ColumnarDuckdb(n, settings, library, hooks),
      ColumnarDuckdbConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarDuckdbOptions, ColumnarDuckdbOptions>,
    library: ColumnarDuckdbNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('duckdb', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /**
   * Opens at start when the database is in memory (`file: ':memory:'`), the memory implementation
   * of the base: it reads no server and no secret, so its `native` reads right after the start.
   * Its own `eager` (`eager: false` keeps it for its first call) and `COLUMNAR_EAGER` win.
   */
  protected override eagerOf(options: ColumnarDuckdbOptions): boolean {
    return options.eager ?? (options.file === ':memory:' || super.eagerOf(options));
  }

  /**
   * Loads `@duckdb/node-api` (an application whose connection never opens never loads it, nor its
   * native binding), opens the database and checks it answers; `isReadOnly` of the options wins
   * over `.native(...)`.
   */
  protected async open(): Promise<DuckDBConnection> {
    const { file, isReadOnly } = this.resolved();
    if (isReadOnly !== undefined && this._library['access_mode'] !== undefined) {
      log.warn('access_mode of .native(...) is overridden by the options', { database: this.name });
    }
    const api = await import('@duckdb/node-api');
    this._api = api;
    const instance = await api.DuckDBInstance.create(file, {
      ...this._library,
      ...(isReadOnly === undefined ? {} : { access_mode: isReadOnly ? 'READ_ONLY' : 'READ_WRITE' }),
    });
    try {
      const connection = await instance.connect();
      await connection.run('SELECT 1');
      this._states.set(connection, { instance, queue: Promise.resolve(), isStopped: false });
      return connection;
    } catch (e) {
      instance.closeSync();
      throw e;
    }
  }

  /**
   * Closes once nothing runs: the library ends the process (Windows) or never settles the statement
   * (macOS) when it is closed under one. The calls under way have `CLOSE_WAIT_MS` to end; then the
   * running one is interrupted and those behind it are refused.
   */
  protected async shut(native: DuckDBConnection): Promise<void> {
    const state = this._stateOf(native);
    if (await timeLimits.outlasts(state.queue, CLOSE_WAIT_MS)) {
      state.isStopped = true;
      do {
        native.interrupt();
      } while (await timeLimits.outlasts(state.queue, INTERRUPT_EVERY_MS));
    }
    state.isStopped = true;
    native.closeSync();
    state.instance?.closeSync();
  }

  protected async run<R>(
    native: DuckDBConnection,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    const values = params as DuckDBValue[] | Record<string, DuckDBValue> | undefined;
    const reader = await this._serial(native, () => native.runAndReadAll(sql, values));
    // Loaded by `open`, which gave the connection this runs on.
    const { ResultReturnType } = this._api ?? (await import('@duckdb/node-api'));
    switch (reader.returnType) {
      case ResultReturnType.QUERY_RESULT:
        return { rows: reader.getRowObjectsJS().map((r) => this._textIntegers(r)) as R[] };
      case ResultReturnType.CHANGED_ROWS:
        return { rows: [], affected: reader.rowsChanged };
      case ResultReturnType.NOTHING:
      case ResultReturnType.INVALID:
        return { rows: [] };
    }
  }

  /** Creates `leyyo_columnar_records` (the key its primary key) when it is missing. */
  protected override async prepareRecords(native: DuckDBConnection): Promise<void> {
    await this.run(
      native,
      'CREATE TABLE IF NOT EXISTS leyyo_columnar_records (key VARCHAR PRIMARY KEY, value VARCHAR NOT NULL)',
    );
  }

  protected override async readRecord(
    native: DuckDBConnection,
    key: string,
  ): Promise<string | undefined> {
    const { rows } = await this.run<{ value: string }>(
      native,
      'SELECT value FROM leyyo_columnar_records WHERE key = ?',
      [key],
    );
    return rows[0]?.value;
  }

  /**
   * One statement each, so it is atomic: DuckDB runs the statements of the connection one at a
   * time, and the primary key refuses a second row of a key.
   */
  protected override async writeRecordIf(
    native: DuckDBConnection,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    if (expected === undefined) {
      if (next === undefined) {
        return (await this.readRecord(native, key)) === undefined;
      }
      const { affected } = await this.run(
        native,
        'INSERT INTO leyyo_columnar_records (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING',
        [key, next],
      );
      return affected === 1;
    }
    const { affected } =
      next === undefined
        ? await this.run(native, 'DELETE FROM leyyo_columnar_records WHERE key = ? AND value = ?', [
            key,
            expected,
          ])
        : await this.run(
            native,
            'UPDATE leyyo_columnar_records SET value = ? WHERE key = ? AND value = ?',
            [next, key, expected],
          );
    return affected === 1;
  }

  protected append(
    native: DuckDBConnection,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    return this._serial(native, () => this._append(native, table, rows));
  }

  /** Loads the rows with DuckDB's appender, in one call of `_serial`. */
  private async _append(
    native: DuckDBConnection,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    // The appender takes values by position, so the column names come from the table.
    const parts = table.split('.');
    // DuckDB names are not case-sensitive, quoted or not; quoting keeps the name a name.
    const quoted = parts.map((p) => `"${p.replaceAll('"', '""')}"`).join('.');
    const columns = (await native.runAndReadAll(`SELECT * FROM ${quoted} LIMIT 0`)).columnNames();
    // The appender takes values by position: a key that is no column would be dropped silently.
    const known = new Set(columns);
    const unknown = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => !known.has(k));
    if (unknown.length > 0) {
      throw new ColumnarQueryError({
        connection: this.name,
        driver: this.tech,
        op: 'insert',
        table,
        columns: unknown,
      });
    }
    const appender = await native.createAppender(
      parts.at(-1) ?? table,
      parts.at(-2) ?? null,
      parts.at(-3) ?? null,
    );
    try {
      for (const row of rows) {
        this._appendRow(appender, columns, row);
      }
      appender.flushSync();
    } catch (e) {
      appender.clear();
      throw e;
    } finally {
      appender.closeSync();
    }
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    const type = TYPE.exec(e.message)?.[1];
    if (type !== undefined) {
      return TYPES[type];
    }
    return VALUE_MESSAGES.some((i) => i.test(e.message)) ? ColumnarQueryError : undefined;
  }

  /**
   * Appends one row, its values in the order of the columns; a missing column gets its default. A
   * `DATE` or `TIMESTAMP` column takes a plain JSON value, an ISO 8601 text, or a `Date`, as the
   * other drivers do (columnar-12): the appender takes only its own values.
   */
  private _appendRow(appender: DuckDBAppender, columns: readonly string[], row: ColumnarRow): void {
    columns.forEach((column, index) => {
      const value = row[column];
      if (!Object.hasOwn(row, column) || value === undefined) {
        appender.appendDefault();
      } else if (value === null) {
        appender.appendNull();
      } else {
        const type = appender.columnType(index);
        appender.appendValue(this._timeValueOf(value, type) ?? (value as DuckDBValue), type);
      }
    });
    appender.endRow();
  }

  /**
   * The value of a `DATE` or `TIMESTAMP` column (`_S`, `_MS`, `_NS`, `TZ`) from an ISO 8601 text or a
   * `Date`; a time without an offset is UTC, a date alone its midnight UTC. `undefined` for another
   * column or a value that is no time, which goes to the appender as it is (and fails there with
   * the library's error). Milliseconds are kept, as a `Date` holds no finer time.
   * @see ISO 8601
   */
  private _timeValueOf(value: unknown, type: DuckDBType): DuckDBValue | undefined {
    const api = this._api;
    if (api === undefined) {
      return undefined;
    }
    this._timeIds ??= this._timeTypes(api);
    if (!this._timeIds.has(type.typeId)) {
      return undefined;
    }
    const date =
      value instanceof Date
        ? value
        : typeof value === 'string'
          ? new Date(TIME_WITHOUT_OFFSET.test(value) ? `${value.replace(' ', 'T')}Z` : value)
          : undefined;
    return date === undefined || Number.isNaN(date.getTime())
      ? undefined
      : api.jsToDuckDBValue(date, type);
  }

  /** The type ids of the columns `_timeValueOf` fills. */
  private _timeTypes(api: typeof DuckdbApi): ReadonlySet<number> {
    const id = api.DuckDBTypeId;
    return new Set<number>([
      id.DATE,
      id.TIMESTAMP,
      id.TIMESTAMP_S,
      id.TIMESTAMP_MS,
      id.TIMESTAMP_NS,
      id.TIMESTAMP_TZ,
    ]);
  }

  /**
   * A value as `execute` gives it: 64-bit and larger integers (`BIGINT`, `HUGEINT`, ...), which the
   * library gives as `bigint`, become strings, as in every driver; lists and structs are walked.
   */
  private _textIntegers(value: unknown): unknown {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (Array.isArray(value)) {
      return value.map((i) => this._textIntegers(i));
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      return Object.fromEntries(
        Object.entries(value).map(([key, i]) => [key, this._textIntegers(i)]),
      );
    }
    return value;
  }

  /**
   * Runs a call on the one connection, after the calls before it: DuckDB runs one statement of a
   * connection at a time, so the time of `queryTimeoutMs` starts when the call runs, and its
   * `interrupt()` stops only that call (a connection with nothing running ignores it). A
   * transaction, temporary tables, `SET` and `USE` stay on the connection; a statement interrupted
   * inside a transaction aborts it, which the caller rolls back.
   */
  private _serial<T>(native: DuckDBConnection, call: () => Promise<T>): Promise<T> {
    const state = this._stateOf(native);
    const timeoutMs = this.queryLimitMs;
    const timed = async (): Promise<T> => {
      if (state.isStopped) {
        throw this._closedError();
      }
      if (timeoutMs === undefined || timeoutMs <= 0) {
        return call();
      }
      const timer = setTimeout(() => {
        // A throw in a timer would end the process (a connection closed while its call ran).
        try {
          native.interrupt();
        } catch (e) {
          this.warnNotStopped(e, {});
        }
      }, timeoutMs);
      try {
        return await call();
      } finally {
        clearTimeout(timer);
      }
    };
    const guarded = async (): Promise<T> => {
      try {
        return await timed();
      } catch (e) {
        // Interrupted by a close, not by its own limit.
        throw state.isStopped && this.errorClassOf(e) === ColumnarTimeoutError
          ? this._closedError(e)
          : e;
      }
    };
    const result = state.queue.then(guarded, guarded);
    state.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The state of a connection; one it did not open itself has no database to close. */
  private _stateOf(native: DuckDBConnection): ConnectionState {
    let state = this._states.get(native);
    if (state === undefined) {
      state = { instance: undefined, queue: Promise.resolve(), isStopped: false };
      this._states.set(native, state);
    }
    return state;
  }

  /** The error of a call the close of its connection stopped. */
  private _closedError(cause?: unknown): ColumnarUnavailableError {
    const params = { connection: this.name, driver: this.tech, op: 'close' };
    return cause === undefined
      ? new ColumnarUnavailableError(params)
      : ColumnarUnavailableError.from(cause, params);
  }
}
