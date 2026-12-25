// Types only: the library is loaded when the connection opens (`open`).
import type { DBSQLClient } from '@databricks/sql';
import { closing, type HookSet, logger } from '@leyyo/core';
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
  // The SQLSTATE of Delta's write conflicts (DELTA_CONCURRENT_APPEND, ..._DELETE_READ, ...).
  '2D521': ColumnarConflictError,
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

/**
 * A logger that writes nothing: the driver's errors reach the caller, mapped, and those of the
 * connection the `error` listener of `open`.
 */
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

/**
 * A write conflict of Delta's optimistic concurrency, by its error class (`[DELTA_CONCURRENT_APPEND]`,
 * `[DELTA_CONCURRENT_DELETE_READ]`, `[DELTA_CONCURRENT_TRANSACTION]`, `[DELTA_METADATA_CHANGED]`,
 * ...) or by the name of its exception in older runtimes (`ConcurrentAppendException`, ...).
 */
const DELTA_CONFLICT =
  /\[DELTA_(CONCURRENT_[A-Z_]+|METADATA_CHANGED|PROTOCOL_CHANGED)\]|Concurrent(Append|DeleteRead|DeleteDelete|Transaction|Write)Exception|MetadataChangedException|ProtocolChangedException/;

/** How many times a record is written when Delta stops it for a conflict. */
const RECORD_ATTEMPTS = 4;

/** The wait before writing a record again after a conflict, times the attempt. */
const RECORD_RETRY_MS = 50;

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
  /**
   * The client of each session, so a session that opens late, after its caller gave up, closes its
   * own client and never the live one.
   */
  private readonly _clients = new WeakMap<DatabricksSession, DBSQLClient>();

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

  /**
   * Loads `@databricks/sql` (an application whose connection never opens never loads it),
   * connects, opens the session and checks it; the options win over `.native(...)`.
   */
  protected async open(): Promise<DatabricksSession> {
    const { catalog, schema, configuration } = this.resolved();
    const timeoutMs = this.queryLimitMs;
    const { DBSQLClient } = await import('@databricks/sql');
    const client = new DBSQLClient({ logger: silent });
    // An error of the connection between calls goes to the library's logger (silent here) and is
    // emitted; without a listener it would be lost (columnar-10). The calls' own errors reach the
    // caller, mapped.
    client.on('error', (e: unknown) => {
      log.warn('the Databricks client reported an error', e, { database: this.name });
    });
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
      this._clients.set(session, client);
      return session;
    } catch (e) {
      await closing.quietly(() => client.close(), {
        area: 'columnar',
        tech: 'databricks',
        what: 'client',
      });
      throw e;
    }
  }

  protected async shut(native: DatabricksSession): Promise<void> {
    const client = this._clients.get(native);
    this._clients.delete(native);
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
   * Creates the Delta table `leyyo_columnar_records` when it is missing, with
   * `delta.isolationLevel = 'Serializable'` and without deletion vectors. Delta has no enforced
   * primary key; `writeRecordIf` relies on its conflict checks instead, and these two properties
   * make them as strict as they go on a table this small: Serializable checks every file another
   * transaction added against what the statement read (WriteSerializable lets blind appends
   * through), and without deletion vectors Databricks checks conflicts by file, not row by row
   * (row-level concurrency resolves some concurrent changes instead of failing them).
   */
  protected override async prepareRecords(native: DatabricksSession): Promise<void> {
    await this.run(
      native,
      "CREATE TABLE IF NOT EXISTS leyyo_columnar_records (key STRING NOT NULL, value STRING NOT NULL) USING DELTA TBLPROPERTIES ('delta.isolationLevel' = 'Serializable', 'delta.enableDeletionVectors' = 'false')",
    );
  }

  protected override async readRecord(
    native: DatabricksSession,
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
   * One statement each, atomic through Delta's optimistic concurrency: a statement reads a
   * snapshot of the table and commits only when no transaction that committed in between changed
   * what it read; otherwise it fails with a `DELTA_CONCURRENT_*` conflict and writes nothing. A
   * record is created with a `MERGE` (`WHEN NOT MATCHED THEN INSERT`), which reads the table, so of
   * two that insert the same key the second fails (a blind `INSERT` reads nothing and would not);
   * it is changed with an `UPDATE` and removed with a `DELETE` that name the value read.
   * `num_affected_rows` of the answer says whether it was written.
   *
   * A conflict says only that another statement touched the table at the same time, maybe for
   * another key or a compaction, so the statement runs again, up to `RECORD_ATTEMPTS` times: it
   * did not commit, and run again it reads the new snapshot, so a taker that lost the race finds
   * the key and writes nothing. A conflict on the last attempt reaches the base, which turns it
   * into `false`.
   */
  protected override async writeRecordIf(
    native: DatabricksSession,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    if (expected === undefined && next === undefined) {
      return (await this.readRecord(native, key)) === undefined;
    }
    const [sql, params] =
      expected === undefined
        ? [
            'MERGE INTO leyyo_columnar_records t USING (SELECT ? AS key, ? AS value) s ON t.key = s.key WHEN NOT MATCHED THEN INSERT (key, value) VALUES (s.key, s.value)',
            [key, next],
          ]
        : next === undefined
          ? ['DELETE FROM leyyo_columnar_records WHERE key = ? AND value = ?', [key, expected]]
          : [
              'UPDATE leyyo_columnar_records SET value = ? WHERE key = ? AND value = ?',
              [next, key, expected],
            ];
    for (let attempt = 1; ; attempt++) {
      try {
        const { affected } = await this.run(native, sql, params);
        return affected === 1;
      } catch (e) {
        if (attempt >= RECORD_ATTEMPTS || !this._isDeltaConflict(e)) {
          throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS * attempt));
      }
    }
  }

  /** Whether an error is a write conflict of Delta: its SQLSTATE `2D521`, its class or name. */
  private _isDeltaConflict(e: unknown): boolean {
    if (typeof e !== 'object' || e === null) {
      return false;
    }
    if (this._sqlStateOf(e) === '2D521') {
      return true;
    }
    const texts = [
      'message' in e ? e.message : undefined,
      'response' in e && typeof e.response === 'object' && e.response !== null
        ? [
            'errorMessage' in e.response ? e.response.errorMessage : undefined,
            'displayMessage' in e.response ? e.response.displayMessage : undefined,
          ]
        : [],
    ].flat();
    return texts.some((t) => typeof t === 'string' && DELTA_CONFLICT.test(t));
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
    if (this._isDeltaConflict(e)) {
      return ColumnarConflictError;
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
      await closing.quietly(() => operation.close(), {
        area: 'columnar',
        tech: 'databricks',
        what: 'operation',
      });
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
