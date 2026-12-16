import { randomUUID } from 'node:crypto';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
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
  type ColumnarSettings,
  type ColumnarHook,
} from '@leyyo/columnar';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  ColumnarDruidConfig,
  type ColumnarDruidConf,
  type ColumnarDruidOptions,
} from './config/druid.config.ts';

/** How long a call may take, its body too, when the options give no `timeoutMs`: 5 minutes. */
const CALL_TIMEOUT_MS = 300_000;

/** The status of a cancel whose statement already ended. */
const NOT_FOUND = 404;

/** The setup of `ColumnarDruid`: `.configure(...)`, `.attach()`. */
export class ColumnarDruidSetup extends ColumnarSetup<
  ColumnarDruid,
  ColumnarDruidOptions,
  ColumnarDruidConf
> {}

/** A parameter of Druid's SQL API. */
interface DruidParameter {
  readonly type: string;
  readonly value: unknown;
}

/** The types of a column in the header row of an answer (`typesHeader`, `sqlTypesHeader`). */
interface DruidColumnType {
  readonly type?: string;
  readonly sqlType?: string;
}

/** The error categories of Druid (`category` of its error answer). */
const CATEGORIES: Readonly<Record<string, ColumnarErrorClass>> = {
  INVALID_INPUT: ColumnarQueryError,
  NOT_FOUND: ColumnarQueryError,
  UNSUPPORTED: ColumnarQueryError,
  UNAUTHORIZED: ColumnarAuthenticationError,
  FORBIDDEN: ColumnarAuthenticationError,
  CAPACITY_EXCEEDED: ColumnarQuotaError,
  TIMEOUT: ColumnarTimeoutError,
  CANCELED: ColumnarTimeoutError,
};

/** HTTP statuses of the SQL API, when its answer has no category. */
const STATUSES: Readonly<Record<number, ColumnarErrorClass>> = {
  400: ColumnarQueryError,
  401: ColumnarAuthenticationError,
  403: ColumnarAuthenticationError,
  404: ColumnarQueryError,
  429: ColumnarQuotaError,
  502: ColumnarUnavailableError,
  503: ColumnarUnavailableError,
  504: ColumnarTimeoutError,
};

/**
 * An Apache Druid cluster over its SQL API (`POST /druid/v2/sql`), through the `HttpClient` of
 * `@leyyo/http`: `ColumnarDruid.create().configure(COLUMNAR_DRUID_CONFIG).attach()` reads
 * `COLUMNAR_DRUID_*`, `.configure({ url })` takes the options. The application attaches an
 * http-client provider (`@leyyo/http-axios`). Parameters are positional, `?` (an array). Druid
 * loads rows through its own ingestion, so `insert` is refused.
 */
export class ColumnarDruid extends ColumnarBase<
  HttpClient,
  ColumnarDruidOptions,
  ColumnarDruidConf
> {
  override readonly hasInsert = false;

  /** The setup of a Druid connection. */
  static create(name?: string): ColumnarDruidSetup {
    return new ColumnarDruidSetup(
      name,
      (settings, n, _library, hooks) => new ColumnarDruid(n, settings, hooks),
      ColumnarDruidConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarDruidOptions, ColumnarDruidConf>,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('druid', name, settings, undefined, hooks);
  }

  protected async open(): Promise<HttpClient> {
    const {
      url,
      timeoutMs,
      tokenProvider,
      headers,
      user,
      password,
      basicAuth: given,
      insecure,
    } = this.resolved();
    const basicAuth =
      given ?? (user === undefined ? undefined : { user, password: password ?? '' });
    const client = new HttpClient({
      baseUrl: url,
      // A third party: no correlation id, no baggage, credentials only when they are given.
      shouldSendCorrelationId: false,
      shouldPropagate: false,
      shouldSendToken: tokenProvider !== undefined || basicAuth !== undefined,
      // 0 leaves the time until the headers to the client's provider (http needs one).
      ...(timeoutMs === undefined || timeoutMs === 0 ? {} : { timeoutMs }),
      ...(tokenProvider === undefined ? {} : { tokenProvider }),
      ...(basicAuth === undefined ? {} : { basicAuth }),
      ...(headers === undefined ? {} : { headers }),
      // The transport policy decides at construction: https:// off loopback, else the exception.
      ...(insecure === undefined ? {} : { insecure }),
    });
    await this.run(client, 'SELECT 1');
    return client;
  }

  protected shut(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected async run<R>(
    native: HttpClient,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.columnar.druid.named-params',
        'Druid takes positional parameters (?) as an array',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Druid SQL binds parameters by position (?); it has no named placeholders.',
          fix: "Write the placeholders as ? and pass an array in their order: execute('SELECT * FROM events WHERE kind = ? AND __time > ?', [kind, since]).",
        },
      );
    }
    const { timeoutMs } = this.resolved();
    const limit = this._limitOf(timeoutMs);
    const sqlQueryId = randomUUID();
    const context = {
      ...this.resolved().context,
      ...this._serverLimitOf(this.queryTimeoutMs, limit.ms),
      sqlQueryId,
    };
    try {
      // Read as it comes, so the body is parsed without losing the digits of a BIGINT (readJson);
      // the header row gives the type of each column. The client's limit runs until the headers
      // came; the signal limits the whole call, the body too.
      const response = await native.stream('POST', 'druid/v2/sql', {
        body: {
          query: sql,
          resultFormat: 'object',
          header: true,
          typesHeader: true,
          sqlTypesHeader: true,
          ...(params === undefined
            ? {}
            : { parameters: (params as readonly unknown[]).map((v) => this._parameterOf(v)) }),
          context,
        },
        ...(limit.signal === undefined ? {} : { signal: limit.signal }),
      });
      const answer = await this.readJson(response.body);
      return { rows: this._rowsOf<R>(Array.isArray(answer) ? answer : []) };
    } catch (e) {
      // The client gave up: Druid goes on with the statement until its own `timeout` (5 minutes
      // by default), whatever the closed request, so it is cancelled there too.
      if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
        void this._cancel(native, sqlQueryId);
      }
      throw e;
    }
  }

  protected append(): Promise<void> {
    // hasInsert is false: the base refuses insert before it gets here.
    return Promise.resolve();
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    // The signal of the call ran out (run): that call took too long.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return ColumnarTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return ColumnarUnavailableError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const category = this._categoryOf(e.sensitive['body']);
    const byCategory = category === undefined ? undefined : CATEGORIES[category];
    if (byCategory !== undefined) {
      return byCategory;
    }
    const status = e.params['status'];
    // Any other error status of the API is a failure of the database.
    return typeof status === 'number' ? (STATUSES[status] ?? ColumnarDatabaseError) : undefined;
  }

  /**
   * The rows of an answer, after its header row: the values of a `BIGINT` column (a `LONG` without
   * an SQL type, from a Druid that does not send it) as strings, so none loses a digit; the other
   * columns as they came.
   */
  private _rowsOf<R>(answer: readonly unknown[]): R[] {
    const [header, ...rows] = answer;
    const types =
      typeof header === 'object' && header !== null
        ? (header as Readonly<Record<string, DruidColumnType | null>>)
        : {};
    const longs = Object.entries(types)
      .filter(([, t]) => (t?.sqlType === undefined ? t?.type === 'LONG' : t.sqlType === 'BIGINT'))
      .map(([name]) => name);
    if (longs.length === 0) {
      return rows as R[];
    }
    return rows.map((r) => {
      const row = { ...(r as Record<string, unknown>) };
      for (const name of longs) {
        const value = row[name];
        if (typeof value === 'number') {
          row[name] = String(value);
        }
      }
      return row as R;
    });
  }

  /** A JavaScript value as a typed parameter of Druid. */
  private _parameterOf(value: unknown): DruidParameter {
    if (typeof value === 'string') {
      return { type: 'VARCHAR', value };
    }
    if (typeof value === 'bigint') {
      return { type: 'BIGINT', value: value.toString() };
    }
    if (typeof value === 'number') {
      return { type: Number.isInteger(value) ? 'BIGINT' : 'DOUBLE', value };
    }
    if (typeof value === 'boolean') {
      return { type: 'BOOLEAN', value };
    }
    if (value instanceof Date) {
      return { type: 'TIMESTAMP', value: value.toISOString().replace('T', ' ').replace('Z', '') };
    }
    throw new DeveloperError(
      'leyyo.columnar.druid.param-type',
      'A Druid parameter is a string, a number, a bigint, a boolean or a Date',
      {
        connection: this.name,
        driver: this.tech,
        type: value === null ? 'null' : typeof value,
        hint: 'Each Druid parameter is sent with an SQL type (VARCHAR, BIGINT, DOUBLE, BOOLEAN, TIMESTAMP), known only for these JavaScript types.',
        fix: 'Pass a string, a number, a bigint, a boolean or a Date; turn other values into one of them first (JSON.stringify(value), String(value)).\nFor NULL, write it into the statement instead of passing it.',
      },
    );
  }

  /** The `category` of Druid's error answer. */
  private _categoryOf(body: unknown): string | undefined {
    if (typeof body !== 'object' || body === null || !('category' in body)) {
      return undefined;
    }
    return typeof body.category === 'string' ? body.category : undefined;
  }

  /**
   * The `timeout` of the query context: `queryTimeoutMs`, never longer than the client waits
   * (`limitMs`), so the server never works on after the client gave up; none (the server's own)
   * when `queryTimeoutMs` is missing.
   */
  private _serverLimitOf(
    queryTimeoutMs: number | undefined,
    limitMs: number | undefined,
  ): { timeout?: number } {
    if (queryTimeoutMs === undefined) {
      return {};
    }
    if (limitMs === undefined || (queryTimeoutMs > 0 && queryTimeoutMs <= limitMs)) {
      return { timeout: queryTimeoutMs };
    }
    return { timeout: limitMs };
  }

  /**
   * Cancels the statement `sqlQueryId` on the server (`DELETE /druid/v2/sql/{sqlQueryId}`), within
   * `cancelTimeoutMs` (5 s by default, `0` for no limit). It never rejects: a failure is logged as
   * a warning; a statement that already ended (404) is no failure.
   */
  private async _cancel(native: HttpClient, sqlQueryId: string): Promise<void> {
    const limitMs = this.cancelLimitMs;
    try {
      await native.delete(`druid/v2/sql/${encodeURIComponent(sqlQueryId)}`, {
        retry: false,
        ...(limitMs === undefined ? {} : { signal: AbortSignal.timeout(limitMs) }),
      });
    } catch (e) {
      if (!(e instanceof BaseError) || e.params['status'] !== NOT_FOUND) {
        this.warnNotStopped(e, { sqlQueryId });
      }
    }
  }

  /**
   * The signal that limits a whole call, its body too, and its time: `timeoutMs`, 5 minutes when
   * it is missing (a streamed answer is never read without an end); none for `0`.
   */
  private _limitOf(timeoutMs: number | undefined): { signal?: AbortSignal; ms?: number } {
    const limitMs = timeoutMs ?? CALL_TIMEOUT_MS;
    return limitMs > 0 ? { signal: AbortSignal.timeout(limitMs), ms: limitMs } : {};
  }
}
