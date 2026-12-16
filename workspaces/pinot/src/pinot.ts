import { BaseError, type HookSet } from '@leyyo/core';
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
  ColumnarPinotConfig,
  type ColumnarPinotConf,
  type ColumnarPinotOptions,
} from './config/pinot.config.ts';

/** How long a call may take, its body too, when the options give no `timeoutMs`: 5 minutes. */
const CALL_TIMEOUT_MS = 300_000;

/** The setup of `ColumnarPinot`: `.configure(...)`, `.attach()`. */
export class ColumnarPinotSetup extends ColumnarSetup<
  ColumnarPinot,
  ColumnarPinotOptions,
  ColumnarPinotConf
> {}

/** The answer of Pinot's broker. */
interface PinotAnswer {
  readonly resultTable?: {
    readonly dataSchema?: {
      readonly columnNames?: readonly string[];
      readonly columnDataTypes?: readonly string[];
    };
    readonly rows?: readonly (readonly unknown[])[];
  };
  readonly exceptions?: readonly { readonly errorCode?: number; readonly message?: string }[];
}

/** The error codes of Pinot (`QueryErrorCode`) and their classes. */
const CODES: Readonly<Record<number, ColumnarErrorClass>> = {
  150: ColumnarQueryError, // SQL_PARSING
  190: ColumnarQueryError, // TABLE_DOES_NOT_EXIST
  700: ColumnarQueryError, // QUERY_VALIDATION
  710: ColumnarQueryError, // UNKNOWN_COLUMN
  720: ColumnarQueryError, // QUERY_PLANNING
  180: ColumnarAuthenticationError, // ACCESS_DENIED
  429: ColumnarQuotaError, // TOO_MANY_REQUESTS
  240: ColumnarTimeoutError, // QUERY_SCHEDULING_TIMEOUT
  250: ColumnarTimeoutError, // EXECUTION_TIMEOUT
  400: ColumnarTimeoutError, // BROKER_TIMEOUT
  410: ColumnarQueryError, // BROKER_RESOURCE_MISSING: the table has no broker resource
  427: ColumnarUnavailableError, // SERVER_NOT_RESPONDING
  503: ColumnarTimeoutError, // QUERY_CANCELLATION
};

/** HTTP statuses of the broker. */
const STATUSES: Readonly<Record<number, ColumnarErrorClass>> = {
  400: ColumnarQueryError,
  401: ColumnarAuthenticationError,
  403: ColumnarAuthenticationError,
  429: ColumnarQuotaError,
  502: ColumnarUnavailableError,
  503: ColumnarUnavailableError,
  504: ColumnarTimeoutError,
};

/**
 * An Apache Pinot cluster over its broker's SQL API (`POST /query/sql`), through the
 * `HttpClient` of `@leyyo/http`: `ColumnarPinot.create().configure(COLUMNAR_PINOT_CONFIG).attach()`
 * reads `COLUMNAR_PINOT_*`, `.configure({ url })` takes the options. The application attaches an
 * http-client provider (`@leyyo/http-axios`). Pinot's SQL API takes no parameters, and Pinot
 * loads rows through its own ingestion, so both are refused.
 */
export class ColumnarPinot extends ColumnarBase<
  HttpClient,
  ColumnarPinotOptions,
  ColumnarPinotConf
> {
  override readonly hasParams = false;
  override readonly hasInsert = false;

  /** The setup of a Pinot connection. */
  static create(name?: string): ColumnarPinotSetup {
    return new ColumnarPinotSetup(
      name,
      (settings, n, _library, hooks) => new ColumnarPinot(n, settings, hooks),
      ColumnarPinotConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarPinotOptions, ColumnarPinotConf>,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('pinot', name, settings, undefined, hooks);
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
    await this._query(client, 'SELECT 1', 'connect');
    return client;
  }

  protected shut(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected run<R>(native: HttpClient, sql: string): Promise<ColumnarResult<R>> {
    return this._query<R>(native, sql, 'execute');
  }

  protected append(): Promise<void> {
    // hasInsert is false: the base refuses insert before it gets here.
    return Promise.resolve();
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    // The signal of the call ran out (_query): that call took too long.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return ColumnarTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return ColumnarUnavailableError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const status = e.params['status'];
    // Any other error status of the API is a failure of the database.
    return typeof status === 'number' ? (STATUSES[status] ?? ColumnarDatabaseError) : undefined;
  }

  /**
   * Runs a statement and turns the table of the answer into rows. The broker answers an error of
   * the statement with 200 and an `exceptions` list: the first one is mapped by its code.
   */
  private async _query<R>(native: HttpClient, sql: string, op: string): Promise<ColumnarResult<R>> {
    const { timeoutMs } = this.resolved();
    const limit = this._limitOf(timeoutMs);
    const options = {
      ...this.resolved().queryOptions,
      ...this._serverLimitOf(this.queryTimeoutMs, limit.ms),
    };
    const queryOptions = Object.entries(options)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(';');
    // Read as it comes, so the body is parsed without losing the digits of a LONG (readJson). The
    // client's limit runs until the headers came; the signal limits the whole call, the body too.
    const response = await native.stream('POST', 'query/sql', {
      body: { sql, ...(queryOptions === '' ? {} : { queryOptions }) },
      ...(limit.signal === undefined ? {} : { signal: limit.signal }),
    });
    const answer = ((await this.readJson(response.body, op)) ?? {}) as PinotAnswer;
    const failure = answer.exceptions?.[0];
    if (failure !== undefined) {
      const cls =
        (failure.errorCode === undefined ? undefined : CODES[failure.errorCode]) ??
        ColumnarDatabaseError;
      throw cls.from(failure, { connection: this.name, driver: this.tech, op });
    }
    const names = answer.resultTable?.dataSchema?.columnNames ?? [];
    const types = answer.resultTable?.dataSchema?.columnDataTypes ?? [];
    const rows = (answer.resultTable?.rows ?? []).map((r) => {
      const row: Record<string, unknown> = {};
      names.forEach((name, index) => {
        row[name] = this._valueOf(r[index], types[index]);
      });
      return row as R;
    });
    return { rows };
  }

  /** A value of a row: a `LONG` (and each one of a `LONG_ARRAY`) as a string, so none loses a digit. */
  private _valueOf(value: unknown, type: string | undefined): unknown {
    if (type === 'LONG' && typeof value === 'number') {
      return String(value);
    }
    if (type === 'LONG_ARRAY' && Array.isArray(value)) {
      return value.map((v: unknown) => (typeof v === 'number' ? String(v) : v));
    }
    return value;
  }

  /**
   * The `timeoutMs` query option: `queryTimeoutMs`, never longer than the client waits (`limitMs`).
   * Pinot goes on with a statement whose request the client closed until this limit (its
   * cancel API needs `pinot.broker.enable.query.cancellation`, off by default), so the server never
   * works on after the client gave up. None (the broker's own, 10 s by default) when
   * `queryTimeoutMs` is missing; `0` is no limit of the driver, so the client's applies.
   */
  private _serverLimitOf(
    queryTimeoutMs: number | undefined,
    limitMs: number | undefined,
  ): { timeoutMs?: number } {
    if (queryTimeoutMs === undefined) {
      return {};
    }
    if (queryTimeoutMs > 0 && (limitMs === undefined || queryTimeoutMs <= limitMs)) {
      return { timeoutMs: queryTimeoutMs };
    }
    return limitMs === undefined ? {} : { timeoutMs: limitMs };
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
