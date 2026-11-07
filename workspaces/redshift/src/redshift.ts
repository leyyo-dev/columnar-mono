import {
  CancelStatementCommand,
  DescribeStatementCommand,
  ExecuteStatementCommand,
  GetStatementResultCommand,
  RedshiftDataClient,
  type Field,
  type RedshiftDataClientConfig,
  type SqlParameter,
} from '@aws-sdk/client-redshift-data';
import { DeveloperError, logger, type BaseError } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarDatabase,
  ColumnarDatabaseError,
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
import { pg } from '@leyyo/sql-postgres';

/** The pool of pg, the client of the PostgreSQL protocol. */
export type RedshiftPool = InstanceType<typeof pg.Pool>;

/** The options of pg's pool. */
export type RedshiftPoolConfig = NonNullable<ConstructorParameters<typeof pg.Pool>[0]>;

/** The options of `.dataApi(...)`. */
export interface RedshiftDataOptions {
  /** The database. */
  readonly database: string;
  /** The workgroup of Redshift Serverless; or `clusterIdentifier`. */
  readonly workgroupName?: string;
  /** The provisioned cluster; or `workgroupName`. */
  readonly clusterIdentifier?: string;
  /** The secret of Secrets Manager with the user and password; or `dbUser` for a cluster. */
  readonly secretArn?: string;
  /** The user of the cluster, with temporary credentials through IAM. */
  readonly dbUser?: string;
  /** The options of the AWS client (`region`, `credentials`, ...). */
  readonly client?: RedshiftDataClientConfig;
  /** How often a running statement is asked for its status; 100 ms by default, up to 1 s. */
  readonly pollIntervalMs?: number;
}

/** Options a Redshift setup collects, by setup method. */
export interface RedshiftSetupOptions extends ColumnarSetupOptions {
  readonly redshift?: RedshiftPoolConfig;
  readonly dataApi?: RedshiftDataOptions;
}

/**
 * The setup of `RedshiftDatabase`: `.columnar(...)`, then `.redshift(...)` or `.dataApi(...)`,
 * then `.attach()`.
 */
export class RedshiftSetup extends ColumnarSetup<RedshiftDatabase, RedshiftSetupOptions> {
  /**
   * Connects over the PostgreSQL protocol with the options of pg's pool (`host`, `port`,
   * `database`, `user`, `password`, `ssl`, `max`, ...); the port is 5439 when missing.
   */
  redshift(options: RedshiftPoolConfig): this {
    return this.set('redshift', options);
  }

  /** Runs the statements through the Redshift Data API: no connection, IAM credentials. */
  dataApi(options: RedshiftDataOptions): this {
    return this.set('dataApi', options);
  }
}

/** How a Redshift connection talks to the database. */
export type RedshiftMode = 'cluster' | 'data-api';

/** The client of a Redshift connection: pg's pool, or the client of the Data API. */
export type RedshiftNative = RedshiftPool | RedshiftDataClient;

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarUnavailableError,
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
  QueryTimeoutException: ColumnarUnavailableError,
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
  TimeoutError: ColumnarUnavailableError,
};

/** Messages of a failed statement of the Data API, which has no code. */
const STATEMENT_MESSAGES: readonly [RegExp, ColumnarErrorClass][] = [
  [/permission denied|not authorized|password authentication failed/i, ColumnarAuthenticationError],
  [/out of memory|disk full|too many/i, ColumnarQuotaError],
  [/cancel|timeout|timed out|terminat/i, ColumnarUnavailableError],
  [
    /syntax error|does not exist|invalid input|cannot be cast|violates|mismatch|invalid digit/i,
    ColumnarQueryError,
  ],
];

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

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

/** A statement of the Data API that failed, for the error's cause. */
interface StatementFailure {
  readonly status: string;
  readonly message: string;
}

/**
 * An Amazon Redshift database, over the PostgreSQL protocol with a pg pool
 * (`.redshift({ host, database, user, password })`) or through the Redshift Data API
 * (`.dataApi({ workgroupName, database })`). Parameters are `$1`, `$2`, ... (an array) on a
 * cluster connection and `:name` (an object) on the Data API. `insert` writes multi-row
 * `INSERT`s; a missing column gets its default.
 */
export class RedshiftDatabase extends ColumnarDatabase<RedshiftNative> {
  /** How the connection talks to the database. */
  readonly mode: RedshiftMode;
  private readonly _pool: RedshiftPoolConfig | undefined;
  private readonly _data: RedshiftDataOptions | undefined;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a Redshift database. */
  static create(name?: string): RedshiftSetup {
    return new RedshiftSetup(name, (o, n) => new RedshiftDatabase(n, o), ['redshift', 'dataApi']);
  }

  protected constructor(name: string | undefined, options: Readonly<RedshiftSetupOptions>) {
    super('redshift', name);
    this._timeoutMs = options.columnar?.queryTimeoutMs;
    // attach() checks that exactly one of .redshift(...) and .dataApi(...) was called.
    this._data = options.dataApi;
    this.mode = this._data === undefined ? 'cluster' : 'data-api';
    this._pool = this._data === undefined ? this._poolOf(options.redshift ?? {}) : undefined;
    this._checkData();
  }

  protected async open(): Promise<RedshiftNative> {
    if (this._data !== undefined) {
      const client = new RedshiftDataClient(this._data.client ?? {});
      try {
        await this._runData(client, 'SELECT 1', undefined, 'connect');
      } catch (e) {
        client.destroy();
        throw e;
      }
      return client;
    }
    const pool = new pg.Pool(this._pool);
    // An idle client that breaks emits on the pool; without a listener the process would exit.
    pool.on('error', (e) => {
      logger.named(this).warn('An idle Redshift connection failed', this.mapError(e, 'idle'));
    });
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end().catch(() => undefined);
      throw e;
    }
    return pool;
  }

  protected async shut(native: RedshiftNative): Promise<void> {
    if (native instanceof RedshiftDataClient) {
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
    if (native instanceof RedshiftDataClient) {
      if (params !== undefined && Array.isArray(params)) {
        throw new DeveloperError(
          'leyyo.columnar.redshift.positional-params',
          'The Redshift Data API takes named parameters (:name) as an object',
          { database: this.name },
        );
      }
      return this._runData<R>(native, sql, this._parametersOf(params), 'execute');
    }
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.columnar.redshift.named-params',
        'Redshift over the PostgreSQL protocol takes positional parameters ($1, $2, ...) as an array',
        { database: this.name },
      );
    }
    return this._runPool<R>(native, sql, params as readonly unknown[] | undefined);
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
      if (native instanceof RedshiftDataClient) {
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
          `INSERT INTO ${table} (${names}) VALUES ${values.join(', ')}`,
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
        await native.query(`INSERT INTO ${table} (${names}) VALUES ${values.join(', ')}`, binds);
      }
    }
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
    const code = 'code' in e && typeof e.code === 'string' ? e.code : undefined;
    if (code !== undefined && SQL_STATE.test(code)) {
      return SQL_STATES[code] ?? SQL_STATE_CLASSES[code.slice(0, 2)];
    }
    if (code !== undefined && NETWORK_CODES.has(code)) {
      return ColumnarUnavailableError;
    }
    if (e instanceof Error && CONNECTION_MESSAGES.some((i) => i.test(e.message))) {
      return ColumnarUnavailableError;
    }
    return undefined;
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

  /** Runs one statement through the Data API and waits for it. */
  private async _runData<R>(
    native: RedshiftDataClient,
    sql: string,
    parameters: SqlParameter[] | undefined,
    op: string,
  ): Promise<ColumnarResult<R>> {
    const data = this._data ?? { database: '' };
    const { Id: id } = await native.send(
      new ExecuteStatementCommand({
        Sql: sql,
        Database: data.database,
        ...(data.workgroupName === undefined ? {} : { WorkgroupName: data.workgroupName }),
        ...(data.clusterIdentifier === undefined
          ? {}
          : { ClusterIdentifier: data.clusterIdentifier }),
        ...(data.secretArn === undefined ? {} : { SecretArn: data.secretArn }),
        ...(data.dbUser === undefined ? {} : { DbUser: data.dbUser }),
        ...(parameters === undefined || parameters.length === 0 ? {} : { Parameters: parameters }),
      }),
    );
    const started = Date.now();
    let waitMs = data.pollIntervalMs ?? 100;
    for (;;) {
      const status = await native.send(new DescribeStatementCommand({ Id: id }));
      switch (status.Status) {
        case 'FINISHED':
          if (status.HasResultSet === true) {
            return { rows: await this._resultOf<R>(native, id ?? '') };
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
      if (this._timeoutMs !== undefined && Date.now() - started > this._timeoutMs) {
        await native.send(new CancelStatementCommand({ Id: id })).catch(() => undefined);
        throw this._failure({ status: 'TIMEOUT', message: 'statement timed out' }, op);
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      waitMs = Math.min(waitMs * 2, MAX_POLL_MS);
    }
  }

  /** Reads every page of the result of a finished statement as rows keyed by column name. */
  private async _resultOf<R>(native: RedshiftDataClient, id: string): Promise<R[]> {
    const rows: R[] = [];
    let token: string | undefined;
    do {
      const page = await native.send(
        new GetStatementResultCommand({
          Id: id,
          ...(token === undefined ? {} : { NextToken: token }),
        }),
      );
      const names = (page.ColumnMetadata ?? []).map(
        (c, index) => c.name ?? `column${String(index)}`,
      );
      for (const record of page.Records ?? []) {
        const row: Record<string, unknown> = {};
        record.forEach((field, index) => {
          row[names[index] ?? `column${String(index)}`] = this._fieldOf(field);
        });
        rows.push(row as R);
      }
      token = page.NextToken;
    } while (token !== undefined);
    return rows;
  }

  /** The value of a field of the Data API. */
  private _fieldOf(field: Field): unknown {
    if (field.isNull === true) {
      return null;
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
          { database: this.name, param: name },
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
        ? ColumnarUnavailableError
        : (STATEMENT_MESSAGES.find(([i]) => i.test(failure.message))?.[1] ?? ColumnarDatabaseError);
    return cls.from(failure, { database: this.name, op });
  }

  /** pg's pool options with Redshift's port when none is given. */
  private _poolOf(options: RedshiftPoolConfig): RedshiftPoolConfig {
    const timeoutMs = this._timeoutMs;
    return {
      ...options,
      port: options.port ?? DEFAULT_PORT,
      ...(timeoutMs === undefined ? {} : { statement_timeout: timeoutMs }),
    };
  }

  /**
   * Checks the options of the Data API.
   * @throws {DeveloperError} `leyyo.columnar.redshift.data-target`.
   */
  private _checkData(): void {
    const data = this._data;
    if (data === undefined) {
      return;
    }
    if ((data.workgroupName === undefined) === (data.clusterIdentifier === undefined)) {
      throw new DeveloperError(
        'leyyo.columnar.redshift.data-target',
        'The Redshift Data API needs exactly one of workgroupName and clusterIdentifier',
        { database: this.name },
      );
    }
  }
}
