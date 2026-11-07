import {
  DuckDBInstance,
  ResultReturnType,
  type DuckDBAppender,
  type DuckDBConnection,
  type DuckDBValue,
} from '@duckdb/node-api';
import {
  ColumnarAuthenticationError,
  ColumnarDatabase,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarSetup,
  ColumnarUnavailableError,
  type ColumnarErrorClass,
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
  type ColumnarSetupOptions,
} from '@leyyo/columnar';

/** The options of `.duckdb(...)`. */
export interface DuckdbOptions {
  /** The path of the database file; `:memory:` for a database in memory. */
  readonly file: string;
  /** Opens the file for reading only. */
  readonly isReadOnly?: boolean;
  /**
   * The configuration of DuckDB (`threads`, `memory_limit`, ...); `access_mode` comes from
   * `isReadOnly` when it is given.
   */
  readonly config?: Readonly<Record<string, string>>;
}

/** Options a DuckDB setup collects, by setup method. */
export interface DuckdbSetupOptions extends ColumnarSetupOptions {
  readonly duckdb?: DuckdbOptions;
}

/** The setup of `DuckdbDatabase`: `.columnar(...)`, `.duckdb({ file })`, `.attach()`. */
export class DuckdbSetup extends ColumnarSetup<DuckdbDatabase, DuckdbSetupOptions> {
  /** Where the database is: a file or `:memory:`; required. */
  duckdb(options: DuckdbOptions): this {
    return this.set('duckdb', options);
  }
}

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
  INTERRUPT: ColumnarUnavailableError,
  Permission: ColumnarAuthenticationError,
};

const TYPE = /^([A-Za-z ]+?) Error: /;

/** Messages of the JavaScript side of the library, for values it cannot convert. */
const VALUE_MESSAGES = [/^input is not /i, /could not be found/i];

/**
 * A DuckDB database in a file or in memory, inside the process:
 * `DuckdbDatabase.create('scratch').duckdb({ file: ':memory:' }).attach()`. Parameters are `?` or
 * `$1` (an array) or `$name` (an object); `insert` goes through DuckDB's appender.
 */
export class DuckdbDatabase extends ColumnarDatabase<DuckDBConnection> {
  private readonly _options: DuckdbOptions;
  private readonly _timeoutMs: number | undefined;
  private _instance: DuckDBInstance | undefined;

  /** The setup of a DuckDB database. */
  static create(name?: string): DuckdbSetup {
    return new DuckdbSetup(name, (o, n) => new DuckdbDatabase(n, o), ['duckdb']);
  }

  protected constructor(name: string | undefined, options: Readonly<DuckdbSetupOptions>) {
    super('duckdb', name);
    // attach() checks that .duckdb(...) was called.
    this._options = options.duckdb ?? { file: ':memory:' };
    this._timeoutMs = options.columnar?.queryTimeoutMs;
  }

  protected async open(): Promise<DuckDBConnection> {
    const { file, isReadOnly, config } = this._options;
    const instance = await DuckDBInstance.create(file, {
      ...config,
      ...(isReadOnly === undefined ? {} : { access_mode: isReadOnly ? 'READ_ONLY' : 'READ_WRITE' }),
    });
    try {
      const connection = await instance.connect();
      await connection.run('SELECT 1');
      this._instance = instance;
      return connection;
    } catch (e) {
      instance.closeSync();
      throw e;
    }
  }

  protected shut(native: DuckDBConnection): Promise<void> {
    native.closeSync();
    this._instance?.closeSync();
    this._instance = undefined;
    return Promise.resolve();
  }

  protected async run<R>(
    native: DuckDBConnection,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    const values = params as DuckDBValue[] | Record<string, DuckDBValue> | undefined;
    const reader = await this._withTimeout(native, () => native.runAndReadAll(sql, values));
    switch (reader.returnType) {
      case ResultReturnType.QUERY_RESULT:
        return { rows: reader.getRowObjectsJS() as R[] };
      case ResultReturnType.CHANGED_ROWS:
        return { rows: [], affected: reader.rowsChanged };
      case ResultReturnType.NOTHING:
      case ResultReturnType.INVALID:
        return { rows: [] };
    }
  }

  protected async append(
    native: DuckDBConnection,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    // The appender takes values by position, so the column names come from the table.
    const columns = (await native.runAndReadAll(`SELECT * FROM ${table} LIMIT 0`)).columnNames();
    const parts = table.split('.');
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

  /** Appends one row, its values in the order of the columns; a missing column gets its default. */
  private _appendRow(appender: DuckDBAppender, columns: readonly string[], row: ColumnarRow): void {
    columns.forEach((column, index) => {
      if (!Object.hasOwn(row, column) || row[column] === undefined) {
        appender.appendDefault();
      } else if (row[column] === null) {
        appender.appendNull();
      } else {
        appender.appendValue(row[column] as DuckDBValue, appender.columnType(index));
      }
    });
    appender.endRow();
  }

  /** Runs a statement, interrupted when it takes longer than `queryTimeoutMs`. */
  private async _withTimeout<T>(native: DuckDBConnection, call: () => Promise<T>): Promise<T> {
    if (this._timeoutMs === undefined) {
      return call();
    }
    const timer = setTimeout(() => {
      native.interrupt();
    }, this._timeoutMs);
    try {
      return await call();
    } finally {
      clearTimeout(timer);
    }
  }
}
