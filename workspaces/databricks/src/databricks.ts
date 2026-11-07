import { DBSQLClient } from '@databricks/sql';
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

/** The connection options of `@databricks/sql`: `host`, `path` and the authentication. */
export type DatabricksConnectionOptions = Parameters<DBSQLClient['connect']>[0];

/** The session of a connection: its open session of `@databricks/sql`. */
export type DatabricksSession = Awaited<ReturnType<DBSQLClient['openSession']>>;

/** A value of a parameter of `@databricks/sql`. */
type ParameterValue = NonNullable<
  Parameters<DatabricksSession['executeStatement']>[1]
>['ordinalParameters'] extends (infer V)[] | undefined
  ? V
  : never;

/** The options of `.databricks(...)`. */
export interface DatabricksOptions {
  /** Where the SQL warehouse or cluster is and how to log in (`host`, `path`, `token`, ...). */
  readonly connection: DatabricksConnectionOptions;
  /** The catalog of the session; the workspace's default when missing. */
  readonly catalog?: string;
  /** The schema of the session; the catalog's default when missing. */
  readonly schema?: string;
  /** Spark configuration of the session (`TIMEZONE`, ...). */
  readonly configuration?: Readonly<Record<string, string>>;
}

/** Options a Databricks setup collects, by setup method. */
export interface DatabricksSetupOptions extends ColumnarSetupOptions {
  readonly databricks?: DatabricksOptions;
}

/** The setup of `DatabricksDatabase`: `.columnar(...)`, `.databricks(...)`, `.attach()`. */
export class DatabricksSetup extends ColumnarSetup<DatabricksDatabase, DatabricksSetupOptions> {
  /** Where the warehouse is, how to log in, and the catalog and schema of the session; required. */
  databricks(options: DatabricksOptions): this {
    return this.set('databricks', options);
  }
}

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarUnavailableError,
};

/** SQLSTATE classes, the first two characters of the code. */
const SQL_STATE_CLASSES: Readonly<Record<string, ColumnarErrorClass>> = {
  '08': ColumnarUnavailableError,
  '28': ColumnarAuthenticationError,
  '53': ColumnarQuotaError,
  '54': ColumnarQuotaError,
  '22': ColumnarQueryError,
  '23': ColumnarQueryError,
  '42': ColumnarQueryError,
};

/** HTTP statuses of the warehouse's endpoint. */
const STATUSES: Readonly<Record<number, ColumnarErrorClass>> = {
  401: ColumnarAuthenticationError,
  403: ColumnarAuthenticationError,
  429: ColumnarQuotaError,
  502: ColumnarUnavailableError,
  503: ColumnarUnavailableError,
  504: ColumnarUnavailableError,
};

/** States of an operation that stopped (`OperationStateError.errorCode`). */
const OPERATION_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  CANCELED: ColumnarUnavailableError,
  CLOSED: ColumnarUnavailableError,
  TIMEOUT: ColumnarUnavailableError,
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

/** The most parameters of one statement of `insert`. */
const MAX_PARAMS = 1000;

/** The columns of the one row a DML statement answers on Delta tables. */
const AFFECTED_COLUMN = 'num_affected_rows';

/** A logger that writes nothing: the driver's errors reach the caller, mapped. */
const silent = { log: (): void => undefined };

const SQL_STATE = /^[0-9A-Z]{5}$/;

/**
 * A Databricks SQL warehouse or cluster:
 * `DatabricksDatabase.create('lake').databricks({ connection: { host, path, token } }).attach()`.
 * The connection holds one session. Parameters are `:name` (an object) or `?` (an array). A DML
 * statement on a Delta table tells `affected`. `insert` writes multi-row `INSERT`s.
 */
export class DatabricksDatabase extends ColumnarDatabase<DatabricksSession> {
  private readonly _options: DatabricksOptions;
  private readonly _timeoutMs: number | undefined;
  private _client: DBSQLClient | undefined;

  /** The setup of a Databricks database. */
  static create(name?: string): DatabricksSetup {
    return new DatabricksSetup(name, (o, n) => new DatabricksDatabase(n, o), ['databricks']);
  }

  protected constructor(name: string | undefined, options: Readonly<DatabricksSetupOptions>) {
    super('databricks', name);
    // attach() checks that .databricks(...) was called.
    this._options = options.databricks ?? { connection: { host: '', path: '', token: '' } };
    this._timeoutMs = options.columnar?.queryTimeoutMs;
  }

  protected async open(): Promise<DatabricksSession> {
    const { connection, catalog, schema, configuration } = this._options;
    const client = new DBSQLClient({ logger: silent });
    try {
      await client.connect(connection);
      const timeout =
        this._timeoutMs === undefined
          ? {}
          : { STATEMENT_TIMEOUT: String(Math.ceil(this._timeoutMs / 1000)) };
      const session = await client.openSession({
        ...(catalog === undefined ? {} : { initialCatalog: catalog }),
        ...(schema === undefined ? {} : { initialSchema: schema }),
        configuration: { ...configuration, ...timeout },
      });
      await this._run(session, 'SELECT 1', undefined);
      this._client = client;
      return session;
    } catch (e) {
      await client.close().catch(() => undefined);
      throw e;
    }
  }

  protected async shut(native: DatabricksSession): Promise<void> {
    const client = this._client;
    this._client = undefined;
    try {
      await native.close();
    } finally {
      await client?.close();
    }
  }

  protected async run<R>(
    native: DatabricksSession,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    const rows = await this._run(native, sql, params);
    const first = rows[0];
    if (rows.length === 1 && first !== undefined && AFFECTED_COLUMN in first) {
      return { rows: [], affected: Number(first[AFFECTED_COLUMN]) };
    }
    return { rows: rows as R[] };
  }

  protected async append(
    native: DatabricksSession,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const names = columns.map((c) => `\`${c.replaceAll('`', '``')}\``).join(', ');
    const size = Math.max(1, Math.floor(MAX_PARAMS / Math.max(1, columns.length)));
    for (let start = 0; start < rows.length; start += size) {
      const params: Record<string, unknown> = {};
      const values = rows.slice(start, start + size).map((r) => {
        const row = columns.map((c) => {
          if (!Object.hasOwn(r, c) || r[c] === undefined) {
            return 'DEFAULT';
          }
          const key = `p${String(Object.keys(params).length)}`;
          params[key] = r[c];
          return `:${key}`;
        });
        return `(${row.join(', ')})`;
      });
      await this._run(
        native,
        `INSERT INTO ${table} (${names}) VALUES ${values.join(', ')}`,
        params,
      );
    }
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (typeof e !== 'object' || e === null) {
      return undefined;
    }
    const name = 'name' in e && typeof e.name === 'string' ? e.name : undefined;
    if (name === 'AuthenticationError') {
      return ColumnarAuthenticationError;
    }
    if (name === 'RetryError') {
      return ColumnarUnavailableError;
    }
    const state = this._sqlStateOf(e);
    if (state !== undefined && SQL_STATE.test(state)) {
      return SQL_STATES[state] ?? SQL_STATE_CLASSES[state.slice(0, 2)];
    }
    if ('errorCode' in e && typeof e.errorCode === 'string') {
      const byState = OPERATION_STATES[e.errorCode];
      if (byState !== undefined) {
        return byState;
      }
    }
    if ('statusCode' in e && typeof e.statusCode === 'number') {
      return STATUSES[e.statusCode];
    }
    if ('code' in e && typeof e.code === 'string' && NETWORK_CODES.has(e.code)) {
      return ColumnarUnavailableError;
    }
    return undefined;
  }

  /** Runs one statement and reads all of its rows. */
  private async _run(
    native: DatabricksSession,
    sql: string,
    params: ColumnarParams | undefined,
  ): Promise<Record<string, unknown>[]> {
    const parameters =
      params === undefined
        ? {}
        : Array.isArray(params)
          ? { ordinalParameters: params as ParameterValue[] }
          : { namedParameters: params as Record<string, ParameterValue> };
    const operation = await native.executeStatement(sql, {
      ...parameters,
      ...(this._timeoutMs === undefined ? {} : { queryTimeout: Math.ceil(this._timeoutMs / 1000) }),
    });
    try {
      return (await operation.fetchAll()) as Record<string, unknown>[];
    } finally {
      await operation.close().catch(() => undefined);
    }
  }

  /** The SQLSTATE of an error: its own, or that of the operation's status. */
  private _sqlStateOf(e: object): string | undefined {
    if ('sqlState' in e && typeof e.sqlState === 'string') {
      return e.sqlState;
    }
    if ('response' in e && typeof e.response === 'object' && e.response !== null) {
      const { response } = e;
      return 'sqlState' in response && typeof response.sqlState === 'string'
        ? response.sqlState
        : undefined;
    }
    return undefined;
  }
}
