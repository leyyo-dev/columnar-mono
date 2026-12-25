import { randomUUID } from 'node:crypto';
import { closing, DeveloperError, type HookSet, logger, transportPolicy } from '@leyyo/core';
// Types only: the library is loaded when the connection opens (`open`).
import type * as ClickhouseApi from '@clickhouse/client';
import type {
  ClickHouseClient,
  ClickHouseClientConfigOptions,
  ClickHouseSettings,
} from '@clickhouse/client';
import {
  ColumnarAuthenticationError,
  ColumnarBase,
  ColumnarDatabaseError,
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
import {
  ColumnarClickhouseConfig,
  type ColumnarClickhouseOptions,
} from './config/clickhouse.config.ts';

/**
 * The library's own options of `.native(...)`: `@clickhouse/client`'s config options (TLS,
 * compression, `clickhouse_settings`, keep-alive, headers, ...). The URL, the credentials and the
 * database are the options'.
 */
export type ColumnarClickhouseNative = Omit<
  ClickHouseClientConfigOptions,
  'url' | 'username' | 'password' | 'database'
>;

/**
 * The setup of `ColumnarClickhouse`: `.configure(...)`, `.native(...)` with the config options of
 * `@clickhouse/client`, `.attach()`.
 */
export class ColumnarClickhouseSetup extends ColumnarSetup<
  ColumnarClickhouse,
  ColumnarClickhouseOptions,
  ColumnarClickhouseOptions,
  ColumnarClickhouseNative
> {}

const log = logger.named('leyyo.columnar.ColumnarClickhouse');

/** The engines whose table every node of a cluster shares. */
const SHARED_ENGINE = /^(Replicated|Shared)/;

/** The class name of the errors the ClickHouse server sends, in `@clickhouse/client`. */
const CLICKHOUSE_ERROR = 'ClickHouseError';

/** The keys of the client's options that the options of the connection set. */
const OWN_KEYS = ['url', 'username', 'password', 'database'] as const;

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
  '159': ColumnarTimeoutError, // TIMEOUT_EXCEEDED
  '209': ColumnarTimeoutError, // SOCKET_TIMEOUT
  '210': ColumnarUnavailableError, // NETWORK_ERROR
  '279': ColumnarUnavailableError, // ALL_CONNECTION_TRIES_FAILED
  '394': ColumnarTimeoutError, // QUERY_WAS_CANCELLED
  '236': ColumnarDatabaseError, // ABORTED
};

/** Messages of the client for a request whose connection broke. */
const CONNECTION_MESSAGES = [/socket hang up/i];

/**
 * The message of the client for a request over its `request_timeout` (`queryTimeoutMs`): that
 * statement took too long, the server is up (504, never a mark-down; 2026-11-15).
 */
const TIMEOUT_MESSAGE = /^timeout error/i;

/** The `request_timeout` of `@clickhouse/client` when its config sets none. */
const CLIENT_REQUEST_TIMEOUT_MS = 30_000;

/** Statements that return rows; everything else runs as a command. */
const READ = /^(?:\(\s*)*(?:SELECT|WITH|SHOW|DESCRIBE|DESC|EXISTS|EXPLAIN)\b/i;

/** Comments in front of a statement: `-- ...` lines and `/* ... *\/` blocks. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/**
 * A ClickHouse database over its HTTP interface:
 * `ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach()` reads
 * `COLUMNAR_CLICKHOUSE_*`, `.configure({ url, user, password, database })` takes the options.
 * Parameters are named and typed in the statement, `{name:Type}`, and given as an object.
 * Selects come back as `JSONEachRow`; `insert` sends the rows as `JSONEachRow` too.
 */
export class ColumnarClickhouse extends ColumnarBase<ClickHouseClient, ColumnarClickhouseOptions> {
  private readonly _library: ColumnarClickhouseNative;
  /** The errors of the client for a statement it gave up on at its limit (`_stoppable`). */
  private readonly _givenUp = new WeakSet<Error>();

  /** The setup of a ClickHouse database. */
  static create(name?: string): ColumnarClickhouseSetup {
    return new ColumnarClickhouseSetup(
      name,
      (settings, n, library, hooks) => new ColumnarClickhouse(n, settings, library, hooks),
      ColumnarClickhouseConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarClickhouseOptions, ColumnarClickhouseOptions>,
    library: ColumnarClickhouseNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('clickhouse', name, settings, library, hooks);
    this._library = library ?? {};
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: ColumnarClickhouseOptions): ColumnarClickhouseOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes over `https://` with the certificate verified (the user and the password go in every
   * request), unless it has an exception (`insecure`). An `http_agent` of `.native(...)` with
   * `rejectUnauthorized: false` reads `unverified`.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: ColumnarClickhouseOptions): void {
    const agent = this._library.http_agent as
      { readonly options?: { readonly rejectUnauthorized?: unknown } } | undefined;
    const isTls = /^https:/i.test(options.url);
    transportPolicy.check({
      kind: 'clickhouse',
      name: this.name,
      address: options.url,
      tls: !isTls
        ? 'none'
        : agent?.options?.rejectUnauthorized === false
          ? 'unverified'
          : 'verified',
      hasCredentials: options.user !== undefined || options.password !== undefined,
      insecure: options.insecure,
      setting: 'COLUMNAR_CLICKHOUSE_URL (https://), or COLUMNAR_CLICKHOUSE_INSECURE_REASON',
    });
  }

  /**
   * Loads `@clickhouse/client` (an application whose connection never opens never loads it),
   * creates the client and checks the credentials; the options win over `.native(...)`.
   */
  protected async open(): Promise<ClickHouseClient> {
    const api = await import('@clickhouse/client');
    const client = api.createClient(this._clientConfig(api));
    try {
      // A query, not a ping: the ping endpoint answers without checking the credentials.
      await client.command({ query: 'SELECT 1' });
    } catch (e) {
      await closing.quietly(() => client.close(), {
        area: 'columnar',
        tech: 'clickhouse',
        what: 'client',
      });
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
        {
          connection: this.name,
          driver: this.tech,
          hint: 'ClickHouse binds parameters by name and type ({name:Type}); it has no positional placeholders.',
          fix: "Write the placeholders as {name:Type} and pass an object: execute('SELECT * FROM events WHERE day = {day:Date}', { day }).",
        },
      );
    }
    const queryParams = params as Record<string, unknown> | undefined;
    const queryId = randomUUID();
    const statement = {
      query: sql,
      query_id: queryId,
      ...(queryParams === undefined ? {} : { query_params: queryParams }),
    };
    return this._stoppable(native, queryId, async (limit) => {
      if (READ.test(sql.replace(LEADING_COMMENTS, ''))) {
        const result = await native.query({ ...statement, ...limit, format: 'JSONEachRow' });
        return { rows: await result.json<R>() };
      }
      await native.command({ ...statement, ...limit });
      return { rows: [] };
    });
  }

  protected async append(
    native: ClickHouseClient,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    // The client puts the table into `INSERT INTO <table>` as it is: each part is quoted here.
    const quoted = table
      .split('.')
      .map((p) => `\`${p.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``)
      .join('.');
    const queryId = randomUUID();
    await this._stoppable(native, queryId, (limit) =>
      native.insert({
        table: quoted,
        values: [...rows],
        format: 'JSONEachRow',
        query_id: queryId,
        ...limit,
      }),
    );
  }

  /**
   * Creates `leyyo_columnar_records` when it is missing. ClickHouse has no conditional update, so a record
   * is a history of rows, one per write: `(key, epoch, value, writer)`, the newest epoch the value
   * and a `NULL` value a removed record. Insert deduplication is the compare-and-set: the table
   * keeps the tokens of its last 10 000 inserts (`non_replicated_deduplication_window`), and an
   * insert with a token it holds is dropped, checked and stored under the lock of the table's
   * parts, so two writers of one epoch never both land. (KeeperMap, ClickHouse's own key-value
   * table with conditional writes, needs `keeper_map_path_prefix` on the server, which most
   * servers lack.) Old epochs stay; they may be pruned later.
   * @throws {DeveloperError} `leyyo.columnar.clickhouse.records-node` when each node has a table of
   * its own.
   */
  protected override async prepareRecords(native: ClickHouseClient): Promise<void> {
    await this.run(
      native,
      'CREATE TABLE IF NOT EXISTS leyyo_columnar_records (key String, epoch UInt64, value Nullable(String), writer String) ' +
        'ENGINE = MergeTree ORDER BY (key, epoch) SETTINGS non_replicated_deduplication_window = 10000',
    );
    await this._checkRecordsNode(native);
  }

  /**
   * Refuses a records table that is local to its node where a request may reach another node: a
   * lease taken on one node is free on the next. A table that all nodes share (`Replicated...`,
   * `Shared...` of ClickHouse Cloud) goes everywhere. Told from the clusters the server is
   * a member of, and from a table that is missing right after it was made (a balancer); nodes that
   * know nothing of each other are not seen when both have the table.
   */
  private async _checkRecordsNode(native: ClickHouseClient): Promise<void> {
    let found: { engine?: string | null; others?: string | number } | undefined;
    try {
      const { rows } = await this.run<NonNullable<typeof found>>(
        native,
        'SELECT (SELECT any(engine) FROM system.tables ' +
          "WHERE database = currentDatabase() AND name = 'leyyo_columnar_records') AS engine, " +
          '(SELECT uniqExact(host_name, port) FROM system.clusters ' +
          "WHERE NOT is_local AND NOT (host_address LIKE '127.%' OR host_address = '::1') " +
          'AND cluster IN (SELECT cluster FROM system.clusters WHERE is_local)) AS others',
      );
      found = rows[0];
    } catch (e) {
      if (this.errorClassOf(e) !== ColumnarAuthenticationError) {
        throw e;
      }
      log.warn(
        'The user may not read system.tables or system.clusters: whether the records are safe on this server is not known',
        e,
        { database: this.name },
      );
      return;
    }
    const engine = found?.engine ?? '';
    const others = Number(found?.others ?? 0);
    if (SHARED_ENGINE.test(engine) || (engine !== '' && others === 0)) {
      return;
    }
    throw new DeveloperError(
      'leyyo.columnar.clickhouse.records-node',
      'The records of a ClickHouse connection are kept on one node, and the connection may reach several',
      {
        connection: this.name,
        driver: this.tech,
        engine,
        otherNodes: others,
        hint: 'leyyo_columnar_records is a MergeTree table of the node that made it, so two pods on two nodes would both take the same lease.',
        fix: 'Replace the table on every node with a replicated one of the same columns (ENGINE = ReplicatedMergeTree ON CLUSTER; the DDL is in the README of @leyyo/columnar-clickhouse, "Records on a cluster"), or keep the records on a connection to a server of one node.',
      },
    );
  }

  /** The value of the newest row of the key; `undefined` without a row or with a `NULL` one. */
  protected override async readRecord(
    native: ClickHouseClient,
    key: string,
  ): Promise<string | undefined> {
    return (await this._latestRecord(native, key)).value;
  }

  /**
   * Reads the newest row of the key (epoch `E`, `0` without one) and, when it holds `expected`,
   * inserts the row of epoch `E + 1` (`next`, `NULL` to remove) with the deduplication token
   * `<key>:<E + 1>` and a writer id of this call. Of the writers that read `E`, the server keeps
   * the first insert and drops the others as duplicates (without an error); the row of `E + 1` then
   * names the one writer that won.
   */
  protected override async writeRecordIf(
    native: ClickHouseClient,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    const latest = await this._latestRecord(native, key);
    if (latest.value !== expected) {
      return false;
    }
    if (next === undefined && expected === undefined) {
      // Missing stays missing: nothing to write.
      return true;
    }
    const epoch = latest.epoch + 1n;
    const writer = randomUUID();
    const queryId = randomUUID();
    await this._stoppable(native, queryId, (limit) =>
      native.insert({
        ...limit,
        table: 'leyyo_columnar_records',
        values: [{ key, epoch: epoch.toString(), value: next ?? null, writer }],
        format: 'JSONEachRow',
        query_id: queryId,
        clickhouse_settings: {
          insert_deduplicate: 1,
          insert_deduplication_token: `${key}:${epoch.toString()}`,
          // An async insert is deduplicated by its own settings and answers before it is written.
          async_insert: 0,
        },
      }),
    );
    const { rows } = await this.run<{ writer: string }>(
      native,
      'SELECT writer FROM leyyo_columnar_records WHERE key = {key:String} AND epoch = {epoch:UInt64} ' +
        'ORDER BY writer LIMIT 1',
      { key, epoch: epoch.toString() },
    );
    return rows[0]?.writer === writer;
  }

  /**
   * The newest row of a record: its epoch (`0n` without a row) and its value (`undefined` without
   * a row or with a `NULL` one). Rows of one epoch are told apart by their writer, the same way
   * `writeRecordIf` picks the winner of an epoch.
   */
  private async _latestRecord(
    native: ClickHouseClient,
    key: string,
  ): Promise<{ epoch: bigint; value: string | undefined }> {
    // 64-bit integers come back as strings (`output_format_json_quote_64bit_integers`), unless
    // `.native(...)` turns it off: both are read.
    const { rows } = await this.run<{ epoch: string | number; value: string | null }>(
      native,
      'SELECT epoch, value FROM leyyo_columnar_records WHERE key = {key:String} ' +
        'ORDER BY epoch DESC, writer ASC LIMIT 1',
      { key },
    );
    const row = rows[0];
    if (row === undefined) {
      return { epoch: 0n, value: undefined };
    }
    return { epoch: BigInt(row.epoch), value: row.value ?? undefined };
  }

  /**
   * Runs a call of the statement `queryId` under the client's limit (`request_timeout`:
   * `queryTimeoutMs`, else the one of `.native(...)`, else the client's own 30 s), which the driver
   * also keeps itself, as an `abort_signal` of the call. The client's `request_timeout` is a socket
   * timeout: before the answer starts it fails with `Timeout error.`, but once the server has sent
   * its headers (ClickHouse sends them with the first block of rows) the client only destroys the
   * request, and reading the answer fails as a dropped connection (`aborted`, `ECONNRESET`), which
   * nothing tells from a server that went away. So an error of the client (never one the server
   * sent) after the signal fired is the client giving up: `ColumnarTimeoutError` (`errorClassOf`).
   *
   * Giving up only closes the HTTP request: ClickHouse goes on with a statement that writes (and
   * with a read, unless `cancel_http_readonly_queries_on_client_close` is on) until
   * `max_execution_time`, or for good without one. The statement is then stopped on the server
   * (`_kill`), without the caller waiting for it.
   */
  private async _stoppable<T>(
    native: ClickHouseClient,
    queryId: string,
    call: (limit: { abort_signal?: AbortSignal }) => Promise<T>,
  ): Promise<T> {
    const limitMs = this._requestLimitMs;
    const signal = limitMs === undefined ? undefined : AbortSignal.timeout(limitMs);
    try {
      return await call(signal === undefined ? {} : { abort_signal: signal });
    } catch (e) {
      if (
        e instanceof Error &&
        !this._isClickhouseError(e) &&
        (signal?.aborted === true || TIMEOUT_MESSAGE.test(e.message))
      ) {
        this._givenUp.add(e);
        void this._kill(native, queryId);
      }
      throw e;
    }
  }

  /**
   * Stops the statement `queryId` on the server (`KILL QUERY ... ASYNC`), within `cancelTimeoutMs`
   * (5 s by default, `0` for no limit). It never rejects: a failure is logged as a warning; a
   * statement that already ended is no failure (`KILL QUERY` finds nothing then).
   */
  private async _kill(native: ClickHouseClient, queryId: string): Promise<void> {
    const limitMs = this.cancelLimitMs;
    try {
      // The id is the driver's own UUID (randomUUID), never a value of the caller.
      await native.command({
        query: `KILL QUERY WHERE query_id = '${queryId}' ASYNC`,
        ...(limitMs === undefined ? {} : { abort_signal: AbortSignal.timeout(limitMs) }),
      });
    } catch (e) {
      this.warnNotStopped(e, { queryId });
    }
  }

  /**
   * Whether `e` is a `ClickHouseError` of `@clickhouse/client` (an error the server sent), matched
   * by the name of its class along its prototypes, so the library need not be loaded to map an
   * error (it is loaded on open).
   */
  private _isClickhouseError(e: unknown): e is ClickhouseApi.ClickHouseError {
    if (!(e instanceof Error) || typeof (e as { code?: unknown }).code !== 'string') {
      return false;
    }
    for (
      let proto: unknown = Object.getPrototypeOf(e);
      proto !== null && proto !== Error.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      if ((proto as { constructor?: { name?: unknown } }).constructor?.name === CLICKHOUSE_ERROR) {
        return true;
      }
    }
    return false;
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (this._isClickhouseError(e)) {
      return CODES[e.code];
    }
    if (e instanceof Error && this._givenUp.has(e)) {
      return ColumnarTimeoutError;
    }
    const code = this._codeOf(e);
    if (this.isNetworkCode(code)) {
      return ColumnarUnavailableError;
    }
    if (!(e instanceof Error)) {
      return undefined;
    }
    if (TIMEOUT_MESSAGE.test(e.message)) {
      return ColumnarTimeoutError;
    }
    return CONNECTION_MESSAGES.some((i) => i.test(e.message))
      ? ColumnarUnavailableError
      : undefined;
  }

  /**
   * The client config: `.native(...)` with the defaults of the driver under it and the options
   * over it. By default 64-bit integers come back as strings, so no digit is lost, and the client
   * logs nothing: its errors reach the caller, mapped.
   */
  private _clientConfig(api: typeof ClickhouseApi): ClickHouseClientConfigOptions {
    const { url, user, password, database, queryTimeoutMs: given } = this.resolved();
    const own = this._library;
    this.warnOverridden(own, OWN_KEYS);
    const settings = {
      output_format_json_quote_64bit_integers: 1,
      ...own.clickhouse_settings,
    } satisfies ClickHouseSettings;
    const config: ClickHouseClientConfigOptions = {
      log: { level: api.ClickHouseLogLevel.OFF },
      ...own,
      url,
      ...(user === undefined ? {} : { username: user }),
      ...(password === undefined ? {} : { password }),
      ...(database === undefined ? {} : { database }),
      clickhouse_settings: settings,
    };
    // The default limit (dsr.10.3) applies only when neither the options nor `.native(...)` set one.
    const isNativeLimited =
      own.request_timeout !== undefined || settings.max_execution_time !== undefined;
    const queryTimeoutMs = given === undefined && isNativeLimited ? undefined : this.queryLimitMs;
    if (queryTimeoutMs === undefined) {
      return config;
    }
    if (own.request_timeout !== undefined) {
      log.warn('request_timeout of .native(...) is overridden by the options', {
        database: this.name,
      });
    }
    if (settings.max_execution_time !== undefined) {
      log.warn(
        'clickhouse_settings.max_execution_time of .native(...) is overridden by the options',
        {
          database: this.name,
        },
      );
    }
    return {
      ...config,
      request_timeout: queryTimeoutMs,
      clickhouse_settings: { ...settings, max_execution_time: Math.ceil(queryTimeoutMs / 1000) },
    };
  }

  /**
   * The client's `request_timeout` in effect (`_clientConfig`): `queryTimeoutMs`, else the one of
   * `.native(...)`, else the client's own 30 s; `undefined` when it is turned off (`0`).
   */
  private get _requestLimitMs(): number | undefined {
    const own = this._library;
    const isNativeLimited =
      own.request_timeout !== undefined ||
      own.clickhouse_settings?.max_execution_time !== undefined;
    const queryTimeoutMs =
      this.resolved().queryTimeoutMs === undefined && isNativeLimited
        ? undefined
        : this.queryLimitMs;
    const limitMs = queryTimeoutMs ?? own.request_timeout ?? CLIENT_REQUEST_TIMEOUT_MS;
    return limitMs > 0 ? limitMs : undefined;
  }

  /** The `code` of a socket error of Node.js. */
  private _codeOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('code' in e)) {
      return undefined;
    }
    return typeof e.code === 'string' ? e.code : undefined;
  }
}
