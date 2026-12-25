import { DeveloperError, type HookSet } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarBase,
  ColumnarConflictError,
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
// Types only: the library is loaded when the connection opens (`open`).
import type SnowflakeSdk from 'snowflake-sdk';
import type { Bind, Binds, Column, Connection, ConnectionOptions } from 'snowflake-sdk';
import {
  ColumnarSnowflakeConfig,
  type ColumnarSnowflakeOptions,
} from './config/snowflake.config.ts';

/** The keys of snowflake-sdk's connection options that the options of the connection set. */
const OWN_KEYS = [
  'account',
  'username',
  'password',
  'warehouse',
  'database',
  'schema',
  'role',
  'authenticator',
  'jsTreatIntegerAsBigInt',
] as const;

/**
 * The library's own options of `.native(...)`: snowflake-sdk's connection options (a private key,
 * an OAuth token, proxies, timeouts of the client, ...). The account, the user, the password, the
 * warehouse, the database, the schema, the role and the authenticator are the options';
 * `jsTreatIntegerAsBigInt` is always on (no integer loses a digit).
 */
export type ColumnarSnowflakeNative = Omit<ConnectionOptions, (typeof OWN_KEYS)[number]>;

/**
 * The setup of `ColumnarSnowflake`: `.configure(...)`, `.native(...)` with the connection options
 * of snowflake-sdk, `.attach()`.
 */
export class ColumnarSnowflakeSetup extends ColumnarSetup<
  ColumnarSnowflake,
  ColumnarSnowflakeOptions,
  ColumnarSnowflakeOptions,
  ColumnarSnowflakeNative
> {}

/** Error codes of the Snowflake server and their classes; they win over the SQLSTATE. */
const SERVER_CODES: Readonly<Record<string, ColumnarErrorClass>> = {
  '000606': ColumnarUnavailableError, // no active warehouse
  '000604': ColumnarTimeoutError, // statement canceled
  '000630': ColumnarTimeoutError, // statement or warehouse timeout
  '003001': ColumnarAuthenticationError, // insufficient privileges
  // A statement that waited for the lock of a table another transaction holds and gave up (too
  // many statements waiting for it): another writer of the same table at the same time.
  '000625': ColumnarConflictError,
};

/** SQLSTATE classes, the first two characters, and single codes. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarTimeoutError,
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

/**
 * Codes of a session that is gone: invalid token (`390104`), gone session (`390111`), expired
 * session or master token (`390112`, `390114`), and the SDK's terminated connection (`407002`).
 */
const SESSION_LOST_CODES = new Set(['390104', '390111', '390112', '390114', '407002']);

/** The first number of the server's login errors (`390100` wrong password, `390144` bad JWT, ...). */
const LOGIN_CODE = /^390\d{3}$/;

/** The most digits of an integer that a JavaScript number holds without losing one (2^53). */
const SAFE_DIGITS = 15;

/**
 * A Snowflake account through one connection of snowflake-sdk:
 * `ColumnarSnowflake.create().configure(COLUMNAR_SNOWFLAKE_CONFIG).attach()` reads
 * `COLUMNAR_SNOWFLAKE_*`, `.configure({ account, user, password, warehouse })` takes the options.
 * Parameters are positional, `?` or `:1` (an array). `insert` binds every row to one `INSERT`,
 * which the SDK sends through a stage when there are many.
 */
export class ColumnarSnowflake extends ColumnarBase<Connection, ColumnarSnowflakeOptions> {
  private readonly _library: ColumnarSnowflakeNative;
  /** snowflake-sdk, loaded once per process by the first open (`_loadSdk`). */
  private static _sdk: Promise<typeof SnowflakeSdk> | undefined;

  /**
   * Loads snowflake-sdk once; concurrent first opens share one load. The SDK writes a log file of
   * its own by default, so its log is turned off once, at the load: its errors reach the caller,
   * mapped.
   */
  private static _loadSdk(): Promise<typeof SnowflakeSdk> {
    ColumnarSnowflake._sdk ??= import('snowflake-sdk').then((m) => {
      m.default.configure({ logLevel: 'OFF' });
      return m.default;
    });
    return ColumnarSnowflake._sdk;
  }

  /** The setup of a Snowflake connection. */
  static create(name?: string): ColumnarSnowflakeSetup {
    return new ColumnarSnowflakeSetup(
      name,
      (settings, n, library, hooks) => new ColumnarSnowflake(n, settings, library, hooks),
      ColumnarSnowflakeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarSnowflakeOptions, ColumnarSnowflakeOptions>,
    library: ColumnarSnowflakeNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('snowflake', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /**
   * Loads snowflake-sdk (an application whose connection never opens never loads it), creates the
   * connection and checks it; the options win over `.native(...)`.
   */
  protected async open(): Promise<Connection> {
    const snowflake = await ColumnarSnowflake._loadSdk();
    const connection = snowflake.createConnection(this._connectionOptions());
    await this._connect(connection);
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
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Snowflake binds parameters by position (? or :1, :2, ...); it has no named placeholders.',
          fix: "Write the placeholders as ? (or :1, :2) and pass an array in their order: execute('SELECT * FROM events WHERE kind = ?', [kind]).",
        },
      );
    }
    const { rows, updated } = await this._execute(native, sql, params as Binds | undefined);
    // Inserts, updates, deletes and merges tell their count; anything else gives -1.
    return updated !== undefined && updated >= 0
      ? { rows: [], affected: updated }
      : { rows: rows as R[] };
  }

  /**
   * Creates `leyyo_columnar_records` in the schema of the connection when it is missing. Its primary key is
   * only informational: Snowflake does not enforce it, so `writeRecordIf` never relies on it.
   */
  protected override async prepareRecords(native: Connection): Promise<void> {
    await this.run(
      native,
      'CREATE TABLE IF NOT EXISTS leyyo_columnar_records (key VARCHAR NOT NULL PRIMARY KEY, value VARCHAR NOT NULL)',
    );
  }

  protected override async readRecord(
    native: Connection,
    key: string,
  ): Promise<string | undefined> {
    // Quoted, so the column comes back lowercase rather than as Snowflake's uppercased VALUE.
    const { rows } = await this.run<{ value: string }>(
      native,
      'SELECT value AS "value" FROM leyyo_columnar_records WHERE key = ?',
      [key],
    );
    return rows[0]?.value;
  }

  /**
   * One statement each, atomic through Snowflake's table locks. Snowflake enforces no primary key,
   * and plain `INSERT`s only add micro-partitions, so they run side by side and two takers would
   * both add a row. `UPDATE`, `DELETE` and `MERGE` (also a `MERGE` that only inserts) take the lock
   * of the table and run one after the other: the second `MERGE` reads the table once the first
   * committed, finds the key and inserts nothing. A record is therefore created with a `MERGE`
   * (`WHEN NOT MATCHED THEN INSERT`), changed with an `UPDATE` and removed with a `DELETE` that
   * name the value read; the count of rows the statement changed (the SDK's sum of its "number of
   * rows inserted / updated / deleted") says whether it was written. A statement that gives up
   * waiting for the lock (`000625`) is a `ColumnarConflictError`, which the base turns into
   * `false`.
   */
  protected override async writeRecordIf(
    native: Connection,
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
        'MERGE INTO leyyo_columnar_records t USING (SELECT ? AS key, ? AS value) s ON t.key = s.key WHEN NOT MATCHED THEN INSERT (key, value) VALUES (s.key, s.value)',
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

  /**
   * A table name quoted part by part, uppercased as Snowflake resolves an unquoted name, so it means
   * the same table and nothing in it can change the statement.
   */
  private _tableOf(table: string): string {
    return table
      .split('.')
      .map((p) => `"${p.toUpperCase().replaceAll('"', '""')}"`)
      .join('.');
  }

  /**
   * A column name as `_tableOf` gives a table's: uppercased, as Snowflake stores an unquoted name. A
   * name given in double quotes (`'"day"'`) keeps its case, for a column made with quotes.
   */
  private _columnOf(column: string): string {
    const exact = /^"(.+)"$/s.exec(column)?.[1];
    // Inside the quotes a doubled quote is one, as in SQL.
    const name = exact === undefined ? column.toUpperCase() : exact.replaceAll('""', '"');
    return `"${name.replaceAll('"', '""')}"`;
  }

  protected async append(
    native: Connection,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    // One statement for every row: a missing column binds NULL.
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const names = columns.map((c) => this._columnOf(c)).join(', ');
    const marks = columns.map(() => '?').join(', ');
    const binds = rows.map((r) => columns.map((c) => (r[c] ?? null) as Bind));
    await this._execute(
      native,
      `INSERT INTO ${this._tableOf(table)} (${names}) VALUES (${marks})`,
      binds,
    );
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

  protected override readonly isSessionLost = (e: unknown): boolean => {
    if (typeof e !== 'object' || e === null || !('code' in e)) {
      return false;
    }
    const code = e.code;
    return (
      (typeof code === 'string' || typeof code === 'number') && SESSION_LOST_CODES.has(String(code))
    );
  };

  /** Runs one statement and gives its rows and the count of rows it changed. */
  private _execute(
    native: Connection,
    sqlText: string,
    binds?: Binds,
  ): Promise<{ rows: unknown[]; updated: number | undefined }> {
    const timeoutMs = this.queryLimitMs;
    return new Promise((resolve, reject) => {
      native.execute({
        sqlText,
        ...(binds === undefined ? {} : { binds }),
        ...(timeoutMs === undefined
          ? {}
          : { parameters: { STATEMENT_TIMEOUT_IN_SECONDS: Math.ceil(timeoutMs / 1000) } }),
        // The SDK calls it from its own code: a throw here would end the process, so a result
        // that cannot be read fails the statement instead.
        complete: (e, statement, rows) => {
          if (this._isFailure(e)) {
            reject(e);
            return;
          }
          try {
            const columns = 'getColumns' in statement ? statement.getColumns() : undefined;
            resolve({
              rows: this._integersOf(rows ?? [], columns ?? []),
              updated: statement.getNumUpdatedRows(),
            });
          } catch (failure) {
            reject(this.mapError(failure));
          }
        },
      });
    });
  }

  /** The connection options of snowflake-sdk: `.native(...)`, then the options over them. */
  private _connectionOptions(): ConnectionOptions {
    const { account, user, password, warehouse, database, schema, role, authenticator } =
      this.resolved();
    const library = this._library as Partial<ConnectionOptions>;
    this.warnOverridden(library, OWN_KEYS);
    return {
      // A heartbeat keeps the session alive while the connection idles; .native(...) may turn it off.
      clientSessionKeepAlive: true,
      ...this._library,
      // Integers come as exact big integers, never as numbers that lose digits; see _integersOf.
      jsTreatIntegerAsBigInt: true,
      account,
      ...(user === undefined ? {} : { username: user }),
      ...(password === undefined ? {} : { password }),
      ...(warehouse === undefined ? {} : { warehouse }),
      ...(database === undefined ? {} : { database }),
      ...(schema === undefined ? {} : { schema }),
      ...(role === undefined ? {} : { role }),
      ...(authenticator === undefined ? {} : { authenticator }),
    };
  }

  /**
   * Whether the error of a callback of the SDK is one. The SDK calls back with `null` when a
   * statement, a connect or a destroy succeeded, although its types say `undefined`.
   */
  private _isFailure(e: unknown): e is Error {
    return e !== undefined && e !== null;
  }

  /**
   * Connects and logs in. `connect` hands every failure to its callback, also the ones
   * `connectAsync` would only log without a callback (a refused login, a network error).
   */
  private _connect(native: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      native.connect((e) => {
        if (this._isFailure(e)) {
          reject(e);
        } else {
          resolve();
        }
      });
    });
  }

  /** Closes a connection; the SDK calls back with a null error when it succeeded. */
  private _destroy(native: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      native.destroy((e) => {
        if (this._isFailure(e)) {
          reject(e);
        } else {
          resolve();
        }
      });
    });
  }

  /**
   * The rows with the values of the integer columns (`NUMBER(p, 0)`) as the contract of the base
   * gives them: Snowflake has one integer type, `INTEGER` and `BIGINT` are `NUMBER(38, 0)`, so a
   * column of more than 15 digits comes as a string, a narrower one as a number. The SDK gives
   * every integer as an exact big integer (`jsTreatIntegerAsBigInt`); its string is the value.
   */
  private _integersOf(rows: unknown[], columns: readonly Column[]): unknown[] {
    const integers = columns.filter(
      (c) => c.isNumber() && c.getType() !== 'real' && c.getScale() === 0,
    );
    if (integers.length === 0) {
      return rows;
    }
    return rows.map((r) => {
      if (typeof r !== 'object' || r === null) {
        return r;
      }
      // A row is an object by default, an array with `rowMode: 'array'` of `.native(...)`.
      const isArray = Array.isArray(r);
      const row = (isArray ? [...(r as unknown[])] : { ...r }) as Record<string | number, unknown>;
      for (const column of integers) {
        const key = isArray ? column.getIndex() : column.getName();
        const value = row[key];
        if (value !== null && value !== undefined) {
          // A big integer of the SDK (or a bigint); its string is the exact value.
          const text = (value as { toString(): string }).toString();
          row[key] = column.getPrecision() > SAFE_DIGITS ? text : Number(text);
        }
      }
      return row;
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
