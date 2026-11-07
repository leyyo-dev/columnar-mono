import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient,
  type ClickHouseClient,
  type ClickHouseClientConfigOptions,
  type ClickHouseSettings,
} from '@clickhouse/client';
import { DeveloperError, logger } from '@leyyo/core';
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

/** Options a ClickHouse setup collects, by setup method. */
export interface ClickhouseSetupOptions extends ColumnarSetupOptions {
  readonly clickhouse?: ClickHouseClientConfigOptions;
}

/** The setup of `ClickhouseDatabase`: `.columnar(...)`, `.clickhouse(...)`, `.attach()`. */
export class ClickhouseSetup extends ColumnarSetup<ClickhouseDatabase, ClickhouseSetupOptions> {
  /**
   * The options of the ClickHouse client (`url`, `username`, `password`, `database`,
   * `clickhouse_settings`, ...); required. Where `.columnar(...)` sets the same thing,
   * `.columnar(...)` wins and a warning is logged at attach.
   */
  clickhouse(options: ClickHouseClientConfigOptions): this {
    return this.set('clickhouse', options);
  }
}

/**
 * The error codes of ClickHouse (`ErrorCodes.cpp`) and their classes. By code, not by type: the
 * client takes the type from the message, which is not always the name of the code.
 */
const CODES: Readonly<Record<string, ColumnarErrorClass>> = {
  '62': ColumnarQueryError, // SYNTAX_ERROR
  '60': ColumnarQueryError, // UNKNOWN_TABLE
  '81': ColumnarQueryError, // UNKNOWN_DATABASE
  '47': ColumnarQueryError, // UNKNOWN_IDENTIFIER
  '46': ColumnarQueryError, // UNKNOWN_FUNCTION
  '50': ColumnarQueryError, // UNKNOWN_TYPE
  '115': ColumnarQueryError, // UNKNOWN_SETTING
  '456': ColumnarQueryError, // UNKNOWN_QUERY_PARAMETER
  '457': ColumnarQueryError, // BAD_QUERY_PARAMETER
  '16': ColumnarQueryError, // NO_SUCH_COLUMN_IN_TABLE
  '57': ColumnarQueryError, // TABLE_ALREADY_EXISTS
  '43': ColumnarQueryError, // ILLEGAL_TYPE_OF_ARGUMENT
  '44': ColumnarQueryError, // ILLEGAL_COLUMN
  '53': ColumnarQueryError, // TYPE_MISMATCH
  '42': ColumnarQueryError, // NUMBER_OF_ARGUMENTS_DOESNT_MATCH
  '36': ColumnarQueryError, // BAD_ARGUMENTS
  '70': ColumnarQueryError, // CANNOT_CONVERT_TYPE
  '6': ColumnarQueryError, // CANNOT_PARSE_TEXT
  '72': ColumnarQueryError, // CANNOT_PARSE_NUMBER
  '27': ColumnarQueryError, // CANNOT_PARSE_INPUT_ASSERTION_FAILED
  '117': ColumnarQueryError, // INCORRECT_DATA
  '516': ColumnarAuthenticationError, // AUTHENTICATION_FAILED
  '192': ColumnarAuthenticationError, // UNKNOWN_USER
  '193': ColumnarAuthenticationError, // WRONG_PASSWORD
  '194': ColumnarAuthenticationError, // REQUIRED_PASSWORD
  '195': ColumnarAuthenticationError, // IP_ADDRESS_NOT_ALLOWED
  '497': ColumnarAuthenticationError, // ACCESS_DENIED
  '164': ColumnarAuthenticationError, // READONLY
  '201': ColumnarQuotaError, // QUOTA_EXCEEDED
  '202': ColumnarQuotaError, // TOO_MANY_SIMULTANEOUS_QUERIES
  '241': ColumnarQuotaError, // MEMORY_LIMIT_EXCEEDED
  '158': ColumnarQuotaError, // TOO_MANY_ROWS
  '307': ColumnarQuotaError, // TOO_MANY_BYTES
  '396': ColumnarQuotaError, // TOO_MANY_ROWS_OR_BYTES
  '252': ColumnarQuotaError, // TOO_MANY_PARTS
  '160': ColumnarQuotaError, // TOO_SLOW
  '159': ColumnarUnavailableError, // TIMEOUT_EXCEEDED
  '209': ColumnarUnavailableError, // SOCKET_TIMEOUT
  '210': ColumnarUnavailableError, // NETWORK_ERROR
  '279': ColumnarUnavailableError, // ALL_CONNECTION_TRIES_FAILED
  '394': ColumnarUnavailableError, // QUERY_WAS_CANCELLED
  '236': ColumnarUnavailableError, // ABORTED
};

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

/** Messages of the client for a request that timed out or broke. */
const CONNECTION_MESSAGES = [/^timeout error/i, /socket hang up/i];

/** Statements that return rows; everything else runs as a command. */
const READ = /^(?:\(\s*)*(?:SELECT|WITH|SHOW|DESCRIBE|DESC|EXISTS|EXPLAIN)\b/i;

/** Comments in front of a statement: `-- ...` lines and `/* ... *\/` blocks. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/**
 * A ClickHouse database over its HTTP interface:
 * `ClickhouseDatabase.create('events').clickhouse({ url, username, password }).attach()`.
 * Parameters are named and typed in the statement, `{name:Type}`, and given as an object.
 * Selects come back as `JSONEachRow`; `insert` sends the rows as `JSONEachRow` too.
 */
export class ClickhouseDatabase extends ColumnarDatabase<ClickHouseClient> {
  private readonly _config: ClickHouseClientConfigOptions;

  /** The setup of a ClickHouse database. */
  static create(name?: string): ClickhouseSetup {
    return new ClickhouseSetup(name, (o, n) => new ClickhouseDatabase(n, o), ['clickhouse']);
  }

  protected constructor(name: string | undefined, options: Readonly<ClickhouseSetupOptions>) {
    super('clickhouse', name);
    this._config = this._configOf(options);
  }

  protected async open(): Promise<ClickHouseClient> {
    const client = createClient(this._config);
    try {
      // A query, not a ping: the ping endpoint answers without checking the credentials.
      await client.command({ query: 'SELECT 1' });
    } catch (e) {
      await client.close().catch(() => undefined);
      throw e;
    }
    return client;
  }

  protected async shut(native: ClickHouseClient): Promise<void> {
    await native.close();
  }

  protected async run<R>(
    native: ClickHouseClient,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    if (params !== undefined && Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.columnar.clickhouse.positional-params',
        'ClickHouse takes named parameters ({name:Type}) as an object',
        { database: this.name },
      );
    }
    const queryParams = params as Record<string, unknown> | undefined;
    const statement = {
      query: sql,
      ...(queryParams === undefined ? {} : { query_params: queryParams }),
    };
    if (READ.test(sql.replace(LEADING_COMMENTS, ''))) {
      const result = await native.query({ ...statement, format: 'JSONEachRow' });
      return { rows: await result.json<R>() };
    }
    await native.command(statement);
    return { rows: [] };
  }

  protected async append(
    native: ClickHouseClient,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    await native.insert({ table, values: [...rows], format: 'JSONEachRow' });
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (e instanceof ClickHouseError) {
      return CODES[e.code];
    }
    const code = this._codeOf(e);
    if (code !== undefined && NETWORK_CODES.has(code)) {
      return ColumnarUnavailableError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return ColumnarUnavailableError;
    }
    return undefined;
  }

  /**
   * The client config: `.clickhouse(...)` with the defaults of the driver under it and the options
   * of `.columnar(...)` over it. By default 64-bit integers come back as strings, so no digit is
   * lost, and the client logs nothing: its errors reach the caller, mapped.
   */
  private _configOf(options: Readonly<ClickhouseSetupOptions>): ClickHouseClientConfigOptions {
    const own = options.clickhouse ?? {};
    const settings = {
      output_format_json_quote_64bit_integers: 1,
      ...own.clickhouse_settings,
    } satisfies ClickHouseSettings;
    const config: ClickHouseClientConfigOptions = {
      log: { level: ClickHouseLogLevel.OFF },
      ...own,
      clickhouse_settings: settings,
    };
    const timeoutMs = options.columnar?.queryTimeoutMs;
    if (timeoutMs === undefined) {
      return config;
    }
    if (own.request_timeout !== undefined || settings.max_execution_time !== undefined) {
      logger.named(this).warn('Timeouts of .clickhouse(...) are overridden by .columnar(...)', {
        database: this.name,
        options: ['request_timeout', 'clickhouse_settings.max_execution_time'],
      });
    }
    return {
      ...config,
      request_timeout: timeoutMs,
      clickhouse_settings: { ...settings, max_execution_time: Math.ceil(timeoutMs / 1000) },
    };
  }

  /** The `code` of a socket error of Node.js. */
  private _codeOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('code' in e)) {
      return undefined;
    }
    return typeof e.code === 'string' ? e.code : undefined;
  }
}
