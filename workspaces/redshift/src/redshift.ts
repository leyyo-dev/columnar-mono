// Types only: the library is loaded when a connection of the Data API opens (`open`).
import type * as RedshiftDataApi from '@aws-sdk/client-redshift-data';
import type {
  Field,
  RedshiftDataClient,
  RedshiftDataClientConfig,
  SqlParameter,
} from '@aws-sdk/client-redshift-data';
import { randomUUID } from 'node:crypto';
import {
  DeveloperError,
  logger,
  timeLimits,
  transportPolicy,
  type BaseError,
  type HookSet,
  type TransportTls,
} from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarBase,
  ColumnarConflictError,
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
import type { pg } from '@leyyo/sql-postgres/sdk';
import { awsCredentials } from '@leyyo/cloud-aws';
import type { ColumnarRedshiftMode } from './columnar-redshift-mode.ts';
import { ColumnarRedshiftConfig, type ColumnarRedshiftOptions } from './config/redshift.config.ts';

/** The pool of pg, the client of the PostgreSQL protocol. */
export type RedshiftPool = InstanceType<typeof pg.Pool>;

/** The options of pg's pool. */
export type RedshiftPoolConfig = NonNullable<ConstructorParameters<typeof pg.Pool>[0]>;

/** The text of a JSON number that is an integer: no fraction, no exponent. */
const INTEGER_TEXT = /^-?\d+$/;

/** The type of a 64-bit integer column in the metadata of the Data API (`BIGINT`). */
const INT8 = 'int8';

/** The keys of pg's pool options that the options of the connection set. */
const POOL_KEYS = ['host', 'port', 'database', 'user', 'password', 'connectionString'] as const;

/** The keys of the AWS client's options that the options of the connection set. */
const DATA_KEYS = ['region', 'endpoint'] as const;

/**
 * The library's own options of `.native(...)`, one part per mode: `pool`, pg's pool options
 * (`max`, `idleTimeoutMillis`, an `ssl` object with the CA, ...) for `cluster`; `dataApi`, the
 * options of the AWS client (retries, a credential provider, ...) for `data-api`. The host, the
 * port, the database, the user, the password, the region and the endpoint are the options'; so are
 * the credentials when the options name a source of them (`@leyyo/cloud-aws`).
 */
export interface ColumnarRedshiftNative {
  /** pg's pool options of a `cluster` connection. */
  readonly pool?: Omit<RedshiftPoolConfig, (typeof POOL_KEYS)[number]>;
  /** The options of the AWS client of a `data-api` connection. */
  readonly dataApi?: Omit<RedshiftDataClientConfig, (typeof DATA_KEYS)[number]>;
}

/**
 * The setup of `ColumnarRedshift`: `.configure(...)`, `.native({ pool, dataApi })` with the
 * options of pg's pool and of the AWS client, `.attach()`.
 */
export class ColumnarRedshiftSetup extends ColumnarSetup<
  ColumnarRedshift,
  ColumnarRedshiftOptions,
  ColumnarRedshiftOptions,
  ColumnarRedshiftNative
> {}

/** The client of a Redshift connection: pg's pool, or the client of the Data API. */
export type RedshiftNative = RedshiftPool | RedshiftDataClient;

const log = logger.named('leyyo.columnar.ColumnarRedshift');

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '40001': ColumnarConflictError,
  '40P01': ColumnarConflictError,
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarTimeoutError,
  '57P01': ColumnarUnavailableError,
  '57P02': ColumnarUnavailableError,
  '57P03': ColumnarUnavailableError,
};

/** SQLSTATE classes, the first two characters of the code. */
const SQL_STATE_CLASSES: Readonly<Record<string, ColumnarErrorClass>> = {
  '08': ColumnarUnavailableError,
  '28': ColumnarAuthenticationError,
  '53': ColumnarQuotaError,
  '22': ColumnarQueryError,
  '23': ColumnarQueryError,
  '42': ColumnarQueryError,
};

const SQL_STATE = /^[0-9A-Z]{5}$/;

/** Names of the exceptions of the AWS SDK and their classes. */
const AWS_ERRORS: Readonly<Record<string, ColumnarErrorClass>> = {
  ValidationException: ColumnarQueryError,
  ResourceNotFoundException: ColumnarQueryError,
  QueryTimeoutException: ColumnarTimeoutError,
  ActiveStatementsExceededException: ColumnarQuotaError,
  ActiveSessionsExceededException: ColumnarQuotaError,
  ThrottlingException: ColumnarQuotaError,
  AccessDeniedException: ColumnarAuthenticationError,
  ExpiredTokenException: ColumnarAuthenticationError,
  UnrecognizedClientException: ColumnarAuthenticationError,
  InvalidSignatureException: ColumnarAuthenticationError,
  CredentialsProviderError: ColumnarAuthenticationError,
  DatabaseConnectionException: ColumnarUnavailableError,
  ExecuteStatementException: ColumnarUnavailableError,
  InternalServerException: ColumnarUnavailableError,
  ServiceUnavailableException: ColumnarUnavailableError,
  TimeoutError: ColumnarTimeoutError,
};

/**
 * Messages of a statement stopped for another transaction on the same table: Redshift's error
 * 1023 comes with the SQLSTATE `XX000` of any internal error, so the message tells it.
 */
const CONFLICT_MESSAGES = [
  /serializable isolation violation/i,
  /could not serialize access/i,
  /deadlock detected/i,
];

/** Messages of a failed statement of the Data API, which has no code. */
const STATEMENT_MESSAGES: readonly [RegExp, ColumnarErrorClass][] = [
  ...CONFLICT_MESSAGES.map((i): [RegExp, ColumnarErrorClass] => [i, ColumnarConflictError]),
  [/permission denied|not authorized|password authentication failed/i, ColumnarAuthenticationError],
  [/out of memory|disk full|too many/i, ColumnarQuotaError],
  [/cancel|timeout|timed out/i, ColumnarTimeoutError],
  [/terminat/i, ColumnarUnavailableError],
  [
    /syntax error|does not exist|invalid input|cannot be cast|violates|mismatch|invalid digit/i,
    ColumnarQueryError,
  ],
];

/** Messages of pg for a connection that broke or could not be made. */
const CONNECTION_MESSAGES = [
  /connection terminated/i,
  /not queryable/i,
  /timeout expired/i,
  /connection timeout/i,
];

/** The most parameters of one statement of `insert` (pg allows 65535, the Data API fewer). */
const MAX_PARAMS = { cluster: 30_000, 'data-api': 1_000 } as const;

const DEFAULT_PORT = 5439;
const MAX_POLL_MS = 1000;
/**
 * How long a Data API statement may run when `queryTimeoutMs` is not set, and how long the check of
 * `open` may take: polling never goes on without an end.
 */
const DATA_TIMEOUT_MS = { statement: 300_000, connect: 30_000 } as const;

/**
 * How long one call of the Data API may take (30 s): each answers at once, whatever its statement
 * does. The AWS client has no limit of its own.
 */
const DATA_CALL_MS = 30_000;

/**
 * The limits of a `cluster` pool when neither the options nor `.native({ pool })` give one: getting
 * a connection (10 s, pg's own default waits forever) and one statement (5 min, `statement_timeout`).
 * They only stop waiting forever on a dead server; `0` in the options turns one off.
 */
const POOL_TIMEOUT_MS = { connect: 10_000, statement: 300_000 } as const;
/** When TCP keepalive first asks an idle peer (10 s); the system's own default is 2 hours. */
const KEEP_ALIVE_DELAY_MS = 10_000;
/** How long past `statement_timeout` the client waits for the server to end the statement itself. */
const SILENT_SERVER_MS = 10_000;
/** The longest time a Node.js timer takes. */
const LONGEST_TIMER_MS = 2_147_483_647;
/** pg's error for a statement past its `query_timeout`. */
const SILENT_MESSAGE = 'Query read timeout';

/**
 * The statements of the records, in Redshift's SQL, with `:name` placeholders (the Data API's
 * form; a cluster connection gets them as `$1`, `$2`, ...). `leyyo_columnar_records` lives in the default
 * schema (`search_path`).
 */
const RECORDS_SQL = {
  create:
    'CREATE TABLE IF NOT EXISTS leyyo_columnar_records ("key" VARCHAR(200) NOT NULL, "value" VARCHAR(65535) NOT NULL)',
  read: 'SELECT "value" FROM leyyo_columnar_records WHERE "key" = :key',
  lock: 'LOCK leyyo_columnar_records',
  // A count over the table always gives one row, so the insert needs no SELECT without FROM.
  insertIfMissing:
    'INSERT INTO leyyo_columnar_records ("key", "value") SELECT CAST(:key AS VARCHAR(200)), CAST(:value AS VARCHAR(65535)) FROM (SELECT COUNT(*) AS n FROM leyyo_columnar_records WHERE "key" = :key) AS c WHERE c.n = 0',
  update:
    'UPDATE leyyo_columnar_records SET "value" = :next WHERE "key" = :key AND "value" = :expected',
  remove: 'DELETE FROM leyyo_columnar_records WHERE "key" = :key AND "value" = :expected',
} as const;

/** A statement of the Data API that failed, for the error's cause. */
interface StatementFailure {
  readonly status: string;
  readonly message: string;
}

/**
 * An Amazon Redshift database, over the PostgreSQL protocol with a pg pool (`mode: 'cluster'`, the
 * default) or through the Redshift Data API (`mode: 'data-api'`):
 * `ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach()` reads
 * `COLUMNAR_REDSHIFT_*`, `.configure({ host, database, user, password })` takes the options.
 * Parameters are `$1`, `$2`, ... (an array) on a cluster connection and `:name` (an object) on
 * the Data API. `insert` writes multi-row `INSERT`s; a missing column gets its default.
 */
export class ColumnarRedshift extends ColumnarBase<RedshiftNative, ColumnarRedshiftOptions> {
  private readonly _library: ColumnarRedshiftNative;
  /** The Data API client library, loaded by `open` in the `data-api` mode. */
  private _dataApi: typeof RedshiftDataApi | undefined;

  /** The setup of a Redshift connection. */
  static create(name?: string): ColumnarRedshiftSetup {
    return new ColumnarRedshiftSetup(
      name,
      (settings, n, library, hooks) => new ColumnarRedshift(n, settings, library, hooks),
      ColumnarRedshiftConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarRedshiftOptions, ColumnarRedshiftOptions>,
    library: ColumnarRedshiftNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('redshift', name, settings, library, hooks);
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
  protected override toOptions(values: ColumnarRedshiftOptions): ColumnarRedshiftOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback a
   * `cluster` connection goes with TLS and the certificate verified, a `data-api` one to an
   * `https://` endpoint (AWS's own when missing, not reported), unless it has an exception
   * (`insecure`). A cluster without a host is refused when it opens (`missing-host`).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: ColumnarRedshiftOptions): void {
    if ((options.mode ?? 'cluster') === 'data-api') {
      const { endpoint } = options;
      if (endpoint === undefined || endpoint === '') {
        return;
      }
      transportPolicy.check({
        kind: 'redshift-data',
        name: this.name,
        address: endpoint,
        tls: /^http:/i.test(endpoint) ? 'none' : 'verified',
        // SigV4 signs every request; the statements and the rows still travel.
        hasCredentials: true,
        insecure: options.insecure,
        setting: 'COLUMNAR_REDSHIFT_ENDPOINT (https://), or COLUMNAR_REDSHIFT_INSECURE_REASON',
      });
      return;
    }
    const { host, port } = options;
    if (host === undefined || host === '') {
      return;
    }
    const { ssl } = this._sslOf(options);
    const tls: TransportTls =
      ssl === undefined || ssl === false
        ? 'none'
        : ssl !== true && ssl.rejectUnauthorized === false
          ? 'unverified'
          : 'verified';
    transportPolicy.check({
      kind: 'redshift',
      name: this.name,
      address: `${host}:${String(port ?? DEFAULT_PORT)}`,
      tls,
      hasCredentials: options.password !== undefined,
      insecure: options.insecure,
      setting:
        'COLUMNAR_REDSHIFT_SSL, the pool.ssl of .native(...) (a private CA: ssl: { ca }), or COLUMNAR_REDSHIFT_INSECURE_REASON',
    });
  }

  /**
   * The `ssl` of pg: off with `ssl: false`; with `ssl: true` the TLS object of `pool.ssl` of
   * `.native(...)` (its CA), else verified TLS; when `ssl` is missing, `pool.ssl` of `.native(...)`,
   * else verified TLS off loopback and nothing on loopback (pg reads `PGSSLMODE` then).
   */
  private _sslOf(options: ColumnarRedshiftOptions): Pick<RedshiftPoolConfig, 'ssl'> {
    const own = this._library.pool?.ssl;
    if (options.ssl === false) {
      return { ssl: false };
    }
    if (options.ssl === true) {
      return { ssl: typeof own === 'object' ? own : true };
    }
    if (own !== undefined) {
      return { ssl: own };
    }
    return options.host !== undefined && !transportPolicy.isLoopback(options.host)
      ? { ssl: true }
      : {};
  }

  /**
   * Whether `native` is the client of the Data API; never before the library was loaded by `open`
   * (a cluster connection never loads it).
   */
  private _isData(native: RedshiftNative): native is RedshiftDataClient {
    return this._dataApi !== undefined && native instanceof this._dataApi.RedshiftDataClient;
  }

  /**
   * The Data API client library, for the code that runs on an open data-api connection.
   * @throws {DeveloperError} `leyyo.columnar.not-open` before a data-api connection opened.
   */
  private get _data(): typeof RedshiftDataApi {
    if (this._dataApi === undefined) {
      throw new DeveloperError(
        'leyyo.columnar.not-open',
        'The Redshift Data API client is loaded when a data-api connection opens',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The driver loads @aws-sdk/client-redshift-data when a connection in the data-api mode opens; nothing runs on the library before that.',
          fix: `Await connect() of the "${this.name}" connection, or make a call on it, before the code that needs the library.`,
        },
      );
    }
    return this._dataApi;
  }

  /** How the connection talks to the database, from its options; `cluster` when missing. */
  get mode(): ColumnarRedshiftMode {
    return this.resolved().mode ?? 'cluster';
  }

  /**
   * Loads the library of the mode (`@aws-sdk/client-redshift-data`, or `pg` from
   * `@leyyo/sql-postgres/sdk`; an application whose connection never opens loads neither), creates
   * the pool or the client of the Data API and checks the database answers; the options win over
   * `.native(...)`.
   * @throws {DeveloperError} `leyyo.columnar.redshift.data-target`,
   * `leyyo.columnar.redshift.missing-host`.
   */
  protected async open(): Promise<RedshiftNative> {
    if (this.mode === 'data-api') {
      // The Data API client is loaded on the first open of a data-api connection, so a cluster
      // one never loads it.
      const api = await import('@aws-sdk/client-redshift-data');
      this._dataApi = api;
      const client = new api.RedshiftDataClient(this._dataConfig());
      this._keepLongs(client);
      try {
        await this._runData(client, 'SELECT 1', undefined, 'connect');
      } catch (e) {
        client.destroy();
        throw e;
      }
      return client;
    }
    // pg is loaded on the first open of a cluster connection, so a data-api one never loads it.
    const { pg } = await import('@leyyo/sql-postgres/sdk');
    const pool = new pg.Pool(this._poolConfig());
    // pg-pool listens to the errors of a client only while it is idle; a client that breaks while
    // it is checked out (through `native`) emits with nobody listening, and the process would
    // exit. So every client keeps a listener of its own for its whole life. It logs the first
    // error only (a broken connection may emit again); the query that runs fails by itself, and
    // pg-pool drops a client that is no longer queryable.
    pool.on('connect', (client) => {
      let hasFailed = false;
      client.on('error', (e) => {
        if (!hasFailed) {
          hasFailed = true;
          log.warn('A Redshift connection failed', this.mapError(e, 'connection'));
        }
      });
    });
    // An idle client that breaks emits on the pool too; without a listener the process would exit.
    // Its own listener has logged it already.
    pool.on('error', () => undefined);
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end().catch(() => undefined);
      throw e;
    }
    return pool;
  }

  protected async shut(native: RedshiftNative): Promise<void> {
    if (this._isData(native)) {
      native.destroy();
      return;
    }
    await native.end();
  }

  protected run<R>(
    native: RedshiftNative,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    if (this._isData(native)) {
      if (params !== undefined && Array.isArray(params)) {
        throw new DeveloperError(
          'leyyo.columnar.redshift.positional-params',
          'The Redshift Data API takes named parameters (:name) as an object',
          {
            connection: this.name,
            driver: this.tech,
            hint: 'In data-api mode the Redshift Data API binds parameters by name (:name); it has no positional placeholders.',
            fix: "Write the placeholders as :name and pass an object: execute('SELECT * FROM events WHERE kind = :kind', { kind }).\nOr use the cluster mode (mode: 'cluster'), which takes $1, $2 with an array.",
          },
        );
      }
      return this._runData<R>(native, sql, this._parametersOf(params), 'execute');
    }
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.columnar.redshift.named-params',
        'Redshift over the PostgreSQL protocol takes positional parameters ($1, $2, ...) as an array',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'In cluster mode Redshift speaks the PostgreSQL protocol, which binds parameters by position ($1, $2, ...).',
          fix: "Write the placeholders as $1, $2 and pass an array in their order: execute('SELECT * FROM events WHERE kind = $1', [kind]).\nOr use the Data API (mode: 'data-api'), which takes :name with an object.",
        },
      );
    }
    return this._runPool<R>(native, sql, params as readonly unknown[] | undefined);
  }

  /**
   * A table name quoted part by part, lowercased as Redshift folds an unquoted name, so it means
   * the same table and nothing in it can change the statement.
   */
  private _tableOf(table: string): string {
    return table
      .split('.')
      .map((p) => `"${p.toLowerCase().replaceAll('"', '""')}"`)
      .join('.');
  }

  protected async append(
    native: RedshiftNative,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const names = columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(', ');
    const size = Math.max(1, Math.floor(MAX_PARAMS[this.mode] / Math.max(1, columns.length)));
    for (let start = 0; start < rows.length; start += size) {
      const chunk = rows.slice(start, start + size);
      if (this._isData(native)) {
        const parameters: SqlParameter[] = [];
        const values = chunk.map((r) =>
          this._valuesOf(columns, r, (v) => {
            if (v === null) {
              return 'NULL';
            }
            parameters.push({ name: `p${String(parameters.length)}`, value: this._textOf(v) });
            return `:p${String(parameters.length - 1)}`;
          }),
        );
        await this._runData(
          native,
          `INSERT INTO ${this._tableOf(table)} (${names}) VALUES ${values.join(', ')}`,
          parameters,
          'insert',
        );
      } else {
        const binds: unknown[] = [];
        const values = chunk.map((r) =>
          this._valuesOf(columns, r, (v) => {
            binds.push(v);
            return `$${String(binds.length)}`;
          }),
        );
        await native.query(
          `INSERT INTO ${this._tableOf(table)} (${names}) VALUES ${values.join(', ')}`,
          binds,
        );
      }
    }
  }

  /** Creates `leyyo_columnar_records` in the default schema when it is missing. */
  protected override async prepareRecords(native: RedshiftNative): Promise<void> {
    await this.run(native, RECORDS_SQL.create);
  }

  protected override async readRecord(
    native: RedshiftNative,
    key: string,
  ): Promise<string | undefined> {
    const { rows } = await this._runRecord<{ value: string }>(native, RECORDS_SQL.read, { key });
    return rows[0]?.value;
  }

  /**
   * One statement each, whose count of changed rows tells whether it wrote. A change or a removal
   * compares the value in its `WHERE` (`UPDATE`, `DELETE`); Redshift runs the writers of one table
   * one after the other, and one that would build on data another changed meanwhile fails with
   * error 1023 (serializable isolation violation, a `ColumnarConflictError`, so `false`). Redshift
   * enforces no primary key, so a create takes the table first: in one transaction `LOCK
   * leyyo_columnar_records`, then an insert that adds the row only while the key has none. A second taker
   * waits for the lock and then finds the row (`0`, so `false`), or fails with 1023 when its
   * snapshot is older (`false` too). On a cluster connection the transaction runs on one client of
   * the pool; the Data API keeps no transaction over several calls, so there the two statements go
   * as one `BatchExecuteStatement`, which runs them as a single transaction, and the count of the
   * insert comes from its second sub-statement.
   */
  protected override async writeRecordIf(
    native: RedshiftNative,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    if (expected === undefined) {
      if (next === undefined) {
        return (await this.readRecord(native, key)) === undefined;
      }
      return (await this._createRecord(native, key, next)) === 1;
    }
    const { affected } =
      next === undefined
        ? await this._runRecord(native, RECORDS_SQL.remove, { key, expected })
        : await this._runRecord(native, RECORDS_SQL.update, { key, expected, next });
    return affected === 1;
  }

  /** Inserts a record while its key has none, under the lock of the table; the rows inserted. */
  private async _createRecord(native: RedshiftNative, key: string, value: string): Promise<number> {
    if (this._isData(native)) {
      const { affected } = await this._runData(
        native,
        [RECORDS_SQL.lock, RECORDS_SQL.insertIfMissing],
        [
          { name: 'key', value: key },
          { name: 'value', value },
        ],
        'set-record',
      );
      return affected ?? 0;
    }
    const positional = this._positional(RECORDS_SQL.insertIfMissing, { key, value });
    const client = await native.connect();
    let isBroken = false;
    try {
      await client.query('BEGIN');
      try {
        await client.query(RECORDS_SQL.lock);
        const result = await client.query(positional.sql, positional.values);
        await client.query('COMMIT');
        return result.rowCount ?? 0;
      } catch (e) {
        if (this._isSilent(e)) {
          // A ROLLBACK would wait behind the statement; the server rolls back without its client.
          isBroken = true;
          throw e;
        }
        await client.query('ROLLBACK').catch(() => {
          isBroken = true;
        });
        throw e;
      }
    } catch (e) {
      isBroken ||= this.errorClassOf(e) === ColumnarUnavailableError;
      throw e;
    } finally {
      // A client whose rollback failed or whose connection broke is dropped, never reused.
      client.release(isBroken ? true : undefined);
    }
  }

  /** Runs a statement of the records written with `:name` placeholders, in the mode's form. */
  private _runRecord<R>(
    native: RedshiftNative,
    sql: string,
    values: Readonly<Record<string, string>>,
  ): Promise<ColumnarResult<R>> {
    if (this._isData(native)) {
      return this.run<R>(native, sql, values);
    }
    const positional = this._positional(sql, values);
    return this.run<R>(native, positional.sql, positional.values);
  }

  /** A statement with `:name` placeholders as `$1`, `$2`, ... and the values in their order. */
  private _positional(
    sql: string,
    values: Readonly<Record<string, string>>,
  ): { sql: string; values: string[] } {
    const names = Object.keys(values);
    return {
      sql: sql.replace(/:([a-z]+)/g, (_, name: string) => `$${String(names.indexOf(name) + 1)}`),
      values: names.map((n) => values[n] ?? ''),
    };
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (typeof e !== 'object' || e === null) {
      return undefined;
    }
    const name = 'name' in e && typeof e.name === 'string' ? e.name : undefined;
    const byName = name === undefined ? undefined : AWS_ERRORS[name];
    if (byName !== undefined) {
      return byName;
    }
    if (e instanceof Error && CONFLICT_MESSAGES.some((i) => i.test(e.message))) {
      return ColumnarConflictError;
    }
    const code = 'code' in e && typeof e.code === 'string' ? e.code : undefined;
    if (code !== undefined && SQL_STATE.test(code)) {
      return SQL_STATES[code] ?? SQL_STATE_CLASSES[code.slice(0, 2)];
    }
    if (this.isNetworkCode(code)) {
      return ColumnarUnavailableError;
    }
    if (this._isSilent(e)) {
      return ColumnarTimeoutError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return ColumnarUnavailableError;
    }
    return undefined;
  }

  /** Whether the server did not answer a statement in time (`query_timeout`): its client is lost. */
  private _isSilent(e: unknown): boolean {
    return e instanceof Error && e.message === SILENT_MESSAGE;
  }

  /** Runs one statement on the pool. */
  private async _runPool<R>(
    native: RedshiftPool,
    sql: string,
    params: readonly unknown[] | undefined,
  ): Promise<ColumnarResult<R>> {
    const result = await (params === undefined
      ? native.query(sql)
      : native.query(sql, [...params]));
    if (result.command === 'SELECT' || result.fields.length > 0) {
      return { rows: result.rows as R[] };
    }
    return result.rowCount === null ? { rows: [] } : { rows: [], affected: result.rowCount };
  }

  /**
   * Runs one statement through the Data API and waits for it; several statements go as one
   * `BatchExecuteStatement`, a single transaction, and give the count of the last one.
   */
  private async _runData<R>(
    native: RedshiftDataClient,
    sql: string | readonly string[],
    parameters: SqlParameter[] | undefined,
    op: string,
  ): Promise<ColumnarResult<R>> {
    const data = this.resolved();
    // `0` sets no limit of its own: the polling still stops at the deadline of the Data API.
    const given = this.queryTimeoutMs === 0 ? undefined : this.queryTimeoutMs;
    const timeoutMs =
      op === 'connect'
        ? Math.min(given ?? DATA_TIMEOUT_MS.connect, DATA_TIMEOUT_MS.connect)
        : (given ?? DATA_TIMEOUT_MS.statement);
    const target = {
      Database: data.database,
      ...(data.workgroupName === undefined ? {} : { WorkgroupName: data.workgroupName }),
      ...(data.clusterIdentifier === undefined
        ? {}
        : { ClusterIdentifier: data.clusterIdentifier }),
      ...(data.secretArn === undefined ? {} : { SecretArn: data.secretArn }),
      ...(data.dbUser === undefined ? {} : { DbUser: data.dbUser }),
      ...(parameters === undefined || parameters.length === 0 ? {} : { Parameters: parameters }),
      // The same for every try of this statement: the service runs it once.
      ClientToken: randomUUID(),
    };
    const until = Date.now() + timeoutMs;
    const isBatch = typeof sql !== 'string';
    const executed = await this._answerOf(until, (abort) =>
      typeof sql === 'string'
        ? native.send(new this._data.ExecuteStatementCommand({ Sql: sql, ...target }), abort)
        : native.send(
            new this._data.BatchExecuteStatementCommand({ Sqls: [...sql], ...target }),
            abort,
          ),
    );
    if (executed === undefined) {
      // Whether the statement runs is not known, and there is no id to cancel it with.
      throw this._failure({ status: 'TIMEOUT', message: 'statement not answered' }, op);
    }
    const { Id: id } = executed;
    let waitMs = data.pollIntervalMs ?? 100;
    for (;;) {
      const status = await this._answerOf(until, (abort) =>
        native.send(new this._data.DescribeStatementCommand({ Id: id }), abort),
      );
      switch (status?.Status) {
        case 'FINISHED':
          if (isBatch) {
            const rows = status.SubStatements?.at(-1)?.ResultRows;
            return rows === undefined || rows < 0 ? { rows: [] } : { rows: [], affected: rows };
          }
          if (status.HasResultSet === true) {
            return { rows: await this._resultOf<R>(native, id ?? '', op) };
          }
          return status.ResultRows === undefined || status.ResultRows < 0
            ? { rows: [] }
            : { rows: [], affected: status.ResultRows };
        case 'FAILED':
        case 'ABORTED':
          throw this._failure({ status: status.Status, message: status.Error ?? '' }, op);
        case 'SUBMITTED':
        case 'PICKED':
        case 'STARTED':
        case 'ALL':
        case undefined:
          break;
      }
      if (Date.now() >= until) {
        // The statement runs on in Redshift after the polling stopped: it is cancelled there,
        // without the caller waiting for it.
        void this._cancelData(native, id);
        throw this._failure({ status: 'TIMEOUT', message: 'statement timed out' }, op);
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      waitMs = Math.min(waitMs * 2, MAX_POLL_MS);
    }
  }

  /**
   * The answer of a call of the Data API, each try within `DATA_CALL_MS`; one without an answer is
   * sent again until `until`. `undefined` when none came. The calls may be repeated: a statement
   * carries its `ClientToken`, the others only read.
   */
  private async _answerOf<T>(
    until: number,
    call: (options: { readonly abortSignal: AbortSignal }) => Promise<T>,
  ): Promise<T | undefined> {
    do {
      const controller = new AbortController();
      const calling = call({ abortSignal: controller.signal });
      const limitMs = Math.max(1, Math.min(DATA_CALL_MS, until - Date.now()));
      if (!(await timeLimits.outlasts(calling, limitMs))) {
        return calling;
      }
      controller.abort();
    } while (Date.now() < until);
    return undefined;
  }

  /**
   * Cancels the Data API statement `id` (`CancelStatement`), within `cancelTimeoutMs` (5 s by
   * default, `0` for no limit). It never rejects: a failure is logged as a warning; a statement
   * that already ended (the service refuses to cancel it) is no failure.
   */
  private async _cancelData(native: RedshiftDataClient, id: string | undefined): Promise<void> {
    if (id === undefined) {
      return;
    }
    const limitMs = this.cancelLimitMs;
    try {
      await native.send(
        new this._data.CancelStatementCommand({ Id: id }),
        limitMs === undefined ? {} : { abortSignal: AbortSignal.timeout(limitMs) },
      );
    } catch (e) {
      const name = typeof e === 'object' && e !== null && 'name' in e ? e.name : undefined;
      if (name !== 'ValidationException' && name !== 'ResourceNotFoundException') {
        this.warnNotStopped(e, { statementId: id });
      }
    }
  }

  /** Reads every page of the result of a finished statement as rows keyed by column name. */
  private async _resultOf<R>(native: RedshiftDataClient, id: string, op: string): Promise<R[]> {
    const rows: R[] = [];
    let token: string | undefined;
    do {
      const input = { Id: id, ...(token === undefined ? {} : { NextToken: token }) };
      // The statement is done: each page has the time of two calls, not what is left of its limit.
      const page = await this._answerOf(Date.now() + 2 * DATA_CALL_MS, (abort) =>
        native.send(new this._data.GetStatementResultCommand(input), abort),
      );
      if (page === undefined) {
        throw this._failure({ status: 'TIMEOUT', message: 'result not answered' }, op);
      }
      const names = (page.ColumnMetadata ?? []).map(
        (c, index) => c.name ?? `column${String(index)}`,
      );
      const types = (page.ColumnMetadata ?? []).map((c) => c.typeName);
      for (const record of page.Records ?? []) {
        const row: Record<string, unknown> = {};
        record.forEach((field, index) => {
          row[names[index] ?? `column${String(index)}`] = this._fieldOf(field, types[index]);
        });
        rows.push(row as R);
      }
      token = page.NextToken;
    } while (token !== undefined);
    return rows;
  }

  /**
   * The value of a field of the Data API; a value of an `int8` column as a string, so a row is
   * plain JSON and none loses a digit (`_keepLongs`).
   */
  private _fieldOf(field: Field, type: string | undefined): unknown {
    if (field.isNull === true) {
      return null;
    }
    if (type === INT8) {
      const value = field.longValue ?? field.stringValue;
      return value === undefined ? null : String(value);
    }
    return (
      field.stringValue ??
      field.longValue ??
      field.doubleValue ??
      field.booleanValue ??
      field.blobValue ??
      null
    );
  }

  /**
   * Keeps the digits of the 64-bit integers of a result. The AWS client parses the answer of
   * `GetStatementResult` with `JSON.parse`, which turns a `longValue` beyond 2^53 into a number
   * that lost digits; a middleware in front of its parser rewrites such a field into a
   * `stringValue` with the exact text, which `_fieldOf` gives as the value.
   */
  private _keepLongs(client: RedshiftDataClient): void {
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const result = await next(args);
        if (context.commandName === 'GetStatementResultCommand') {
          await this._rewriteLongs(result.response);
        }
        return result;
      },
      // After the parser of the client (which is `normal`), so it sees the answer first.
      { step: 'deserialize', name: 'leyyoColumnarKeepLongs', priority: 'low' },
    );
  }

  /**
   * Reads the body of a successful answer whole and writes it back with every `longValue` that a
   * number cannot hold exactly turned into a `stringValue` of its text.
   */
  private async _rewriteLongs(response: unknown): Promise<void> {
    if (typeof response !== 'object' || response === null) {
      return;
    }
    const answer = response as { statusCode?: unknown; body?: unknown };
    if (typeof answer.statusCode !== 'number' || answer.statusCode >= 300) {
      return;
    }
    const body = answer.body;
    let bytes: Uint8Array;
    if (body instanceof Uint8Array) {
      bytes = body;
    } else if (typeof body === 'object' && body !== null && Symbol.asyncIterator in body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks);
    } else {
      return;
    }
    const text = Buffer.from(bytes).toString('utf8');
    const parsed: unknown = JSON.parse(
      text,
      (key: string, value: unknown, context?: { source?: string }) => {
        if (
          key === 'longValue' &&
          typeof value === 'number' &&
          !Number.isSafeInteger(value) &&
          context?.source !== undefined &&
          INTEGER_TEXT.test(context.source)
        ) {
          return context.source;
        }
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          typeof (value as { longValue?: unknown }).longValue === 'string'
        ) {
          // A field is a union of one value: the exact text goes as its string value.
          return { stringValue: (value as { longValue: string }).longValue };
        }
        return value;
      },
    );
    answer.body = new TextEncoder().encode(JSON.stringify(parsed));
  }

  /** The parameters of the Data API from an object of named values; every value as text. */
  private _parametersOf(params: ColumnarParams | undefined): SqlParameter[] | undefined {
    if (params === undefined) {
      return undefined;
    }
    return Object.entries(params).map(([name, value]) => {
      if (value === null || value === undefined) {
        throw new DeveloperError(
          'leyyo.columnar.redshift.null-param',
          'The Redshift Data API takes no null parameter; write NULL into the statement',
          {
            connection: this.name,
            driver: this.tech,
            param: name,
            hint: 'The Redshift Data API sends every parameter as text and has no null value for one.',
            fix: `Leave the ${name} parameter out and write NULL into the statement where it stands.`,
          },
        );
      }
      return { name, value: this._textOf(value) };
    });
  }

  /** The `(...)` of one row: `DEFAULT` for a missing column, a placeholder for a value. */
  private _valuesOf(
    columns: readonly string[],
    row: ColumnarRow,
    placeholder: (value: unknown) => string,
  ): string {
    const values = columns.map((c) =>
      !Object.hasOwn(row, c) || row[c] === undefined ? 'DEFAULT' : placeholder(row[c]),
    );
    return `(${values.join(', ')})`;
  }

  /** A value as the text the Data API takes. */
  private _textOf(value: unknown): string {
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value === 'object' && value !== null) {
      return JSON.stringify(value);
    }
    return String(value);
  }

  /**
   * The error of a statement of the Data API that failed: by its message, which has no code; the
   * failure (status and message) as its cause.
   */
  private _failure(failure: StatementFailure, op: string): BaseError {
    const cls =
      failure.status === 'TIMEOUT'
        ? ColumnarTimeoutError
        : (STATEMENT_MESSAGES.find(([i]) => i.test(failure.message))?.[1] ?? ColumnarDatabaseError);
    return cls.from(failure, { connection: this.name, driver: this.tech, op });
  }

  /** pg's pool options: `pool` of `.native(...)`, then the options over it. */
  private _poolConfig(): RedshiftPoolConfig {
    const { host, port, database, user, password, ssl } = this.resolved();
    // Without a host pg would read PGHOST or take localhost by itself; the driver gives every value.
    if (host === undefined || host === '') {
      throw new DeveloperError(
        'leyyo.columnar.redshift.missing-host',
        'A Redshift connection in cluster mode needs the host of its cluster',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'In cluster mode (the default) the driver connects over the PostgreSQL protocol and gives pg every value itself, the host included.',
          fix: `Give the "${this.name}" connection its host: .configure({ host, database, user, password }) or COLUMNAR_REDSHIFT_HOST (COLUMNAR_REDSHIFT_<NAME>_HOST for a named connection).\nOr use the Data API: mode: 'data-api' with workgroupName or clusterIdentifier.`,
        },
      );
    }
    const library = this._library.pool ?? {};
    this.warnOverridden(library, POOL_KEYS, 'pool.');
    const timeoutMs = this.queryTimeoutMs;
    const { connectTimeoutMs } = this.resolved();
    if (connectTimeoutMs !== undefined && library.connectionTimeoutMillis !== undefined) {
      log.warn('pool.connectionTimeoutMillis of .native(...) is overridden by connectTimeoutMs', {
        database: this.name,
      });
    }
    if (ssl !== undefined && library.ssl !== undefined && typeof library.ssl !== 'object') {
      log.warn('pool.ssl of .native(...) is overridden by the options', { database: this.name });
    }
    if (timeoutMs !== undefined && library.statement_timeout !== undefined) {
      log.warn('pool.statement_timeout of .native(...) is overridden by queryTimeoutMs', {
        database: this.name,
      });
    }
    // A connection string would win over every option in pg (its server and its sslmode), past
    // the transport report: its type leaves it out, and one given anyway is dropped with the
    // warning above (columnar-252).
    const rest: Record<string, unknown> = { ...library };
    delete rest['connectionString'];
    const statementMs = timeoutMs ?? library.statement_timeout ?? POOL_TIMEOUT_MS.statement;
    // The server ends a statement at `statement_timeout`; one that fell silent (a frozen host, a
    // network that drops packets) ends nothing, and the client would wait and stay taken.
    const silentMs =
      library.query_timeout ??
      (Number(statementMs) > 0
        ? Math.min(Number(statementMs) + SILENT_SERVER_MS, LONGEST_TIMER_MS)
        : undefined);
    return {
      ...(rest as typeof library),
      host,
      port: port ?? DEFAULT_PORT,
      database,
      user,
      password,
      // ssl: false turns TLS off; true keeps a TLS object of .native(...) (its CA), or verified
      // TLS; missing, verified TLS off loopback (common-1660).
      ...this._sslOf(this.resolved()),
      statement_timeout: statementMs,
      ...(silentMs === undefined ? {} : { query_timeout: silentMs }),
      connectionTimeoutMillis:
        connectTimeoutMs ?? library.connectionTimeoutMillis ?? POOL_TIMEOUT_MS.connect,
      // TCP keepalive finds a peer that is gone while a client waits for a long statement.
      keepAlive: library.keepAlive ?? true,
      keepAliveInitialDelayMillis: library.keepAliveInitialDelayMillis ?? KEEP_ALIVE_DELAY_MS,
    };
  }

  /**
   * The options of the AWS client: `dataApi` of `.native(...)`, then the region, the endpoint and
   * the credentials (`@leyyo/cloud-aws`) of the options over it. Checks the target of the
   * statements.
   * @throws {DeveloperError} `leyyo.columnar.redshift.data-target`; `leyyo.cloud.aws.*` when the
   * credential options don't fit together.
   */
  private _dataConfig(): RedshiftDataClientConfig {
    const options = this.resolved();
    const { workgroupName, clusterIdentifier, region, endpoint } = options;
    if ((workgroupName === undefined) === (clusterIdentifier === undefined)) {
      throw new DeveloperError(
        'leyyo.columnar.redshift.data-target',
        'The Redshift Data API needs exactly one of workgroupName and clusterIdentifier',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A statement of the Data API goes to one target: a Redshift Serverless workgroup or a provisioned cluster, never both or none.',
          fix: `Give the "${this.name}" connection one of them: .configure({ mode: 'data-api', workgroupName: 'analytics', database, region }) for Serverless, or clusterIdentifier for a provisioned cluster.\nIn the config: COLUMNAR_REDSHIFT_WORKGROUP_NAME or COLUMNAR_REDSHIFT_CLUSTER_IDENTIFIER (with _<NAME>_ for a named connection).`,
        },
      );
    }
    const library = this._library.dataApi ?? {};
    this.warnOverridden(library, DATA_KEYS, 'dataApi.');
    const credentials = awsCredentials.sdkProviderOf(options);
    if (credentials !== undefined) {
      this.warnOverridden(library, ['credentials'], 'dataApi.');
    }
    return {
      ...library,
      ...(region === undefined ? {} : { region }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(credentials === undefined ? {} : { credentials }),
    };
  }
}
