import { DeveloperError } from '@leyyo/core';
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
import snowflake, {
  type Bind,
  type Binds,
  type Connection,
  type ConnectionOptions,
} from 'snowflake-sdk';

/** Options a Snowflake setup collects, by setup method. */
export interface SnowflakeSetupOptions extends ColumnarSetupOptions {
  readonly snowflake?: ConnectionOptions;
}

/** The setup of `SnowflakeDatabase`: `.columnar(...)`, `.snowflake(...)`, `.attach()`. */
export class SnowflakeSetup extends ColumnarSetup<SnowflakeDatabase, SnowflakeSetupOptions> {
  /**
   * The connection options of snowflake-sdk (`account`, `username`, `password` or
   * `authenticator` with `privateKey`, `warehouse`, `database`, `schema`, `role`, ...); required.
   */
  snowflake(options: ConnectionOptions): this {
    return this.set('snowflake', options);
  }
}

// The SDK writes a log file of its own by default; its errors reach the caller, mapped.
snowflake.configure({ logLevel: 'OFF' });

/** Error codes of the Snowflake server and their classes; they win over the SQLSTATE. */
const SERVER_CODES: Readonly<Record<string, ColumnarErrorClass>> = {
  '000606': ColumnarUnavailableError, // no active warehouse
  '000604': ColumnarUnavailableError, // statement canceled
  '000630': ColumnarUnavailableError, // statement or warehouse timeout
  '003001': ColumnarAuthenticationError, // insufficient privileges
};

/** SQLSTATE classes, the first two characters, and single codes. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarUnavailableError,
  '08001': ColumnarUnavailableError,
  '08': ColumnarAuthenticationError,
  '28': ColumnarAuthenticationError,
  '42': ColumnarQueryError,
  '22': ColumnarQueryError,
  '53': ColumnarQuotaError,
};

/** Error codes of the SDK for a connection that broke or could not be made. */
const SDK_NETWORK_CODES = new Set([401001, 401002, 401003, 402001, 402002]);

/** Error codes of the SDK for values it cannot bind. */
const SDK_BIND_CODES = new Set([409007, 409008]);

/** The first number of the server's login errors (`390100` wrong password, `390144` bad JWT, ...). */
const LOGIN_CODE = /^390\d{3}$/;

/**
 * A Snowflake account through one connection of snowflake-sdk:
 * `SnowflakeDatabase.create('dwh').snowflake({ account, username, password, warehouse }).attach()`.
 * Parameters are positional, `?` or `:1` (an array). `insert` binds every row to one `INSERT`,
 * which the SDK sends through a stage when there are many.
 */
export class SnowflakeDatabase extends ColumnarDatabase<Connection> {
  private readonly _options: ConnectionOptions;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a Snowflake database. */
  static create(name?: string): SnowflakeSetup {
    return new SnowflakeSetup(name, (o, n) => new SnowflakeDatabase(n, o), ['snowflake']);
  }

  protected constructor(name: string | undefined, options: Readonly<SnowflakeSetupOptions>) {
    super('snowflake', name);
    // attach() checks that .snowflake(...) was called.
    this._options = options.snowflake ?? { account: '' };
    this._timeoutMs = options.columnar?.queryTimeoutMs;
  }

  protected async open(): Promise<Connection> {
    const connection = snowflake.createConnection(this._options);
    await connection.connectAsync();
    try {
      await this._execute(connection, 'SELECT 1');
    } catch (e) {
      await this._destroy(connection).catch(() => undefined);
      throw e;
    }
    return connection;
  }

  protected shut(native: Connection): Promise<void> {
    return this._destroy(native);
  }

  protected async run<R>(
    native: Connection,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.columnar.snowflake.named-params',
        'Snowflake takes positional parameters (? or :1) as an array',
        { database: this.name },
      );
    }
    const { rows, updated } = await this._execute(native, sql, params as Binds | undefined);
    // Inserts, updates, deletes and merges tell their count; anything else gives -1.
    return updated !== undefined && updated >= 0
      ? { rows: [], affected: updated }
      : { rows: rows as R[] };
  }

  protected async append(
    native: Connection,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    // One statement for every row: a missing column binds NULL.
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const names = columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(', ');
    const marks = columns.map(() => '?').join(', ');
    const binds = rows.map((r) => columns.map((c) => (r[c] ?? null) as Bind));
    await this._execute(native, `INSERT INTO ${table} (${names}) VALUES (${marks})`, binds);
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (typeof e !== 'object' || e === null) {
      return undefined;
    }
    const code = 'code' in e ? e.code : undefined;
    if (typeof code === 'number') {
      if (SDK_NETWORK_CODES.has(code)) {
        return ColumnarUnavailableError;
      }
      if (SDK_BIND_CODES.has(code)) {
        return ColumnarQueryError;
      }
    }
    // Server errors carry their code as text (`'002003'`), the SDK's as a number.
    const server = typeof code === 'string' || typeof code === 'number' ? String(code) : undefined;
    if (server !== undefined) {
      const byCode = SERVER_CODES[server];
      if (byCode !== undefined) {
        return byCode;
      }
      if (LOGIN_CODE.test(server)) {
        return ColumnarAuthenticationError;
      }
    }
    const state = 'sqlState' in e && typeof e.sqlState === 'string' ? e.sqlState : undefined;
    if (state !== undefined) {
      return SQL_STATES[state] ?? SQL_STATES[state.slice(0, 2)];
    }
    if ('response' in e && this._statusOf(e.response) === 429) {
      return ColumnarQuotaError;
    }
    return undefined;
  }

  /** Runs one statement and gives its rows and the count of rows it changed. */
  private _execute(
    native: Connection,
    sqlText: string,
    binds?: Binds,
  ): Promise<{ rows: unknown[]; updated: number | undefined }> {
    return new Promise((resolve, reject) => {
      native.execute({
        sqlText,
        ...(binds === undefined ? {} : { binds }),
        ...(this._timeoutMs === undefined
          ? {}
          : {
              parameters: {
                STATEMENT_TIMEOUT_IN_SECONDS: Math.ceil(this._timeoutMs / 1000),
              },
            }),
        complete: (e, statement, rows) => {
          if (e !== undefined) {
            reject(e);
            return;
          }
          resolve({ rows: rows ?? [], updated: statement.getNumUpdatedRows() });
        },
      });
    });
  }

  /** Closes a connection. */
  private _destroy(native: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      native.destroy((e) => {
        if (e === undefined) {
          resolve();
        } else {
          reject(e);
        }
      });
    });
  }

  /** The HTTP status of the response of an SDK error. */
  private _statusOf(response: unknown): number | undefined {
    if (typeof response !== 'object' || response === null || !('statusCode' in response)) {
      return undefined;
    }
    return typeof response.statusCode === 'number' ? response.statusCode : undefined;
  }
}
