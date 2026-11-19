import { DBSQLClient } from '@databricks/sql';
import { logger, type HookSet } from '@leyyo/core';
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
import {
  ColumnarDatabricksConfig,
  type ColumnarDatabricksConf,
  type ColumnarDatabricksOptions,
} from './config/databricks.config.ts';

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

/** The keys of the connection options that the options of the connection set. */
const OWN_KEYS = ['host', 'path', 'token'] as const;

/** `Omit` for each member of a union, so every way to log in stays its own. */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * The library's own options of `.native(...)`: the connection options of `@databricks/sql`
 * (another way to log in, e.g. `{ authType: 'databricks-oauth', ... }`, a proxy, TLS, retries).
 * The host, the path and the token are the options'.
 */
export type ColumnarDatabricksNative = Partial<
  OmitEach<DatabricksConnectionOptions, (typeof OWN_KEYS)[number]>
>;

/**
 * The setup of `ColumnarDatabricks`: `.configure(...)`, `.native(...)` with the connection options
 * of `@databricks/sql`, `.attach()`.
 */
export class ColumnarDatabricksSetup extends ColumnarSetup<
  ColumnarDatabricks,
  ColumnarDatabricksOptions,
  ColumnarDatabricksConf,
  ColumnarDatabricksNative
> {}

const log = logger.named('leyyo.columnar.ColumnarDatabricks');

/** Single SQLSTATE codes; they win over the classes of their two-letter class. */
const SQL_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  '42501': ColumnarAuthenticationError,
  '57014': ColumnarTimeoutError,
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
  504: ColumnarTimeoutError,
};

/** States of an operation that stopped (`OperationStateError.errorCode`). */
const OPERATION_STATES: Readonly<Record<string, ColumnarErrorClass>> = {
  CANCELED: ColumnarTimeoutError,
  CLOSED: ColumnarUnavailableError,
  TIMEOUT: ColumnarTimeoutError,
};

/** The most parameters of one statement of `insert`. */
const MAX_PARAMS = 1000;

/** The columns of the one row a DML statement answers on Delta tables. */
const AFFECTED_COLUMN = 'num_affected_rows';

/** A logger that writes nothing: the driver's errors reach the caller, mapped. */
const silent = { log: (): void => undefined };

/** `TTypeId.DECIMAL_TYPE` of the Thrift protocol of Databricks. */
const DECIMAL_TYPE = 15;

/** The part of the schema of an answer (`getSchema` of an operation) the driver reads. */
interface DatabricksSchema {
  readonly columns: readonly {
    readonly columnName: string;
    readonly typeDesc: {
      readonly types: readonly { readonly primitiveEntry?: { readonly type: number } | null }[];
    };
  }[];
}

const SQL_STATE = /^[0-9A-Z]{5}$/;

/** Messages of a session that is gone, of the driver and of the server. */
const SESSION_LOST = /session was closed or has expired|invalid sessionhandle/i;

/**
 * A Databricks SQL warehouse or cluster:
 * `ColumnarDatabricks.create().configure(COLUMNAR_DATABRICKS_CONFIG).attach()` reads
 * `COLUMNAR_DATABRICKS_*`, `.configure({ host, path, token })` takes the options. The connection
 * holds one session, opened again when the server lets it expire. Parameters are `:name` (an object) or `?` (an array). A DML statement on a
 * Delta table tells `affected`. `insert` writes multi-row `INSERT`s.
 */
export class ColumnarDatabricks extends ColumnarBase<
  DatabricksSession,
  ColumnarDatabricksOptions,
  ColumnarDatabricksConf
> {
  private readonly _library: ColumnarDatabricksNative;
  private _client: DBSQLClient | undefined;

  /** The setup of a Databricks connection. */
  static create(name?: string): ColumnarDatabricksSetup {
    return new ColumnarDatabricksSetup(
      name,
      (settings, n, library, hooks) => new ColumnarDatabricks(n, settings, library, hooks),
      ColumnarDatabricksConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarDatabricksOptions, ColumnarDatabricksConf>,
    library: ColumnarDatabricksNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('databricks', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /** Connects, opens the session and checks it; the options win over `.native(...)`. */
  protected async open(): Promise<DatabricksSession> {
    const { catalog, schema, configuration } = this.resolved();
    const timeoutMs = this.queryLimitMs;
    const client = new DBSQLClient({ logger: silent });
    try {
      await client.connect(this._connectionOptions());
      const timeout =
        timeoutMs === undefined ? {} : { STATEMENT_TIMEOUT: String(Math.ceil(timeoutMs / 1000)) };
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

  /**
   * A table name quoted part by part (Databricks names are not case-sensitive, quoted or not), so
   * nothing in it can change the statement.
   */
  private _tableOf(table: string): string {
    return table
      .split('.')
      .map((p) => `\`${p.replaceAll('`', '``')}\``)
      .join('.');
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
        `INSERT INTO ${this._tableOf(table)} (${names}) VALUES ${values.join(', ')}`,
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
    if ('code' in e && this.isNetworkCode(e.code)) {
      return ColumnarUnavailableError;
    }
    return undefined;
  }

  /**
   * The session is gone: the driver's own check (`The session was closed or has expired`) or the
   * server's invalid handle (`Invalid SessionHandle`), when it expired on the server.
   */
  protected override readonly isSessionLost = (e: unknown): boolean =>
    typeof e === 'object' &&
    e !== null &&
    'message' in e &&
    typeof e.message === 'string' &&
    SESSION_LOST.test(e.message);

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
    const timeoutMs = this.queryLimitMs;
    const operation = await native.executeStatement(sql, {
      ...parameters,
      ...(timeoutMs === undefined ? {} : { queryTimeout: Math.ceil(timeoutMs / 1000) }),
    });
    try {
      const rows = (await operation.fetchAll()) as Record<string, unknown>[];
      return this._exact(rows, await this._decimalsOf(operation, rows));
    } finally {
      await operation.close().catch(() => undefined);
    }
  }

  /**
   * The rows in the shape of the contract of the base: a 64-bit integer (a `bigint` of
   * `preserveBigNumericPrecision`) as its exact text, like every driver; a DECIMAL as a number, as
   * the library gave it before the flag (its exact text would change the type the callers get).
   */
  private _exact(
    rows: Record<string, unknown>[],
    decimals: ReadonlySet<string>,
  ): Record<string, unknown>[] {
    return rows.map((r) => {
      let copy: Record<string, unknown> | undefined;
      for (const [key, value] of Object.entries(r)) {
        const exact =
          typeof value === 'bigint'
            ? value.toString()
            : decimals.has(key) && typeof value === 'string'
              ? Number(value)
              : value;
        if (exact !== value) {
          copy ??= { ...r };
          copy[key] = exact;
        }
      }
      return copy ?? r;
    });
  }

  /** The names of the DECIMAL columns of an answer; none for an answer without text values. */
  private async _decimalsOf(
    operation: { getSchema?: () => Promise<DatabricksSchema | null> },
    rows: readonly Record<string, unknown>[],
  ): Promise<ReadonlySet<string>> {
    const first = rows[0];
    if (
      first === undefined ||
      typeof operation.getSchema !== 'function' ||
      !Object.values(first).some((v) => typeof v === 'string')
    ) {
      return new Set();
    }
    const schema = await operation.getSchema();
    return new Set(
      (schema?.columns ?? [])
        .filter((c) => c.typeDesc.types[0]?.primitiveEntry?.type === DECIMAL_TYPE)
        .map((c) => c.columnName),
    );
  }

  /**
   * The connection options of `@databricks/sql`: `.native(...)`, then the host, the path and the
   * token of the options over them. A token logs in with it, whatever `authType` `.native(...)`
   * gives.
   */
  private _connectionOptions(): DatabricksConnectionOptions {
    const { host, path, token } = this.resolved();
    const library = this._library as Record<string, unknown>;
    this.warnOverridden(library, OWN_KEYS);
    // BIGINT values come as exact `bigint`s (and DECIMALs as exact text), not as numbers that lose
    // digits beyond 2^53; `_exact` gives them the shape of the contract. `.native(...)` may turn it
    // off.
    const exact = { preserveBigNumericPrecision: true };
    if (token === undefined) {
      return { ...exact, ...this._library, host, path } as DatabricksConnectionOptions;
    }
    if (library['authType'] !== undefined && library['authType'] !== 'access-token') {
      log.warn('authType of .native(...) is overridden by the token of the options', {
        database: this.name,
      });
    }
    return {
      ...exact,
      ...this._library,
      host,
      path,
      authType: 'access-token',
      token,
    };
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
