import { BaseError } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarDatabase,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarSetup,
  ColumnarUnavailableError,
  type ColumnarErrorClass,
  type ColumnarResult,
  type ColumnarSetupOptions,
} from '@leyyo/columnar';
import {
  HttpClient,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  type BasicAuthProvider,
  type BasicCredentials,
  type TokenProvider,
} from '@leyyo/http';

/** The options of `.pinot(...)`. */
export interface PinotOptions {
  /** The address of a broker: `http://pinot-broker:8099`. */
  readonly url: string;
  /** How long a request may take; the provider's default when missing. */
  readonly timeoutMs?: number;
  /** Gives the bearer token of every request, when the cluster takes one; or `basicAuth`. */
  readonly tokenProvider?: TokenProvider;
  /**
   * The user and password of Basic auth (the cluster's basic security), or a function that gives
   * them for every request; or `tokenProvider`.
   */
  readonly basicAuth?: BasicCredentials | BasicAuthProvider;
  /** Headers of every request; never `Authorization`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Query options of every statement (`useMultistageEngine`, ...), sent as `key=value;...`. */
  readonly queryOptions?: Readonly<Record<string, string | number | boolean>>;
}

/** Options a Pinot setup collects, by setup method. */
export interface PinotSetupOptions extends ColumnarSetupOptions {
  readonly pinot?: PinotOptions;
}

/** The setup of `PinotDatabase`: `.columnar(...)`, `.pinot(...)`, `.attach()`. */
export class PinotSetup extends ColumnarSetup<PinotDatabase, PinotSetupOptions> {
  /** Where the broker is and how to reach it; required. */
  pinot(options: PinotOptions): this {
    return this.set('pinot', options);
  }
}

/** The answer of Pinot's broker. */
interface PinotAnswer {
  readonly resultTable?: {
    readonly dataSchema?: { readonly columnNames?: readonly string[] };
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
  240: ColumnarUnavailableError, // QUERY_SCHEDULING_TIMEOUT
  250: ColumnarUnavailableError, // EXECUTION_TIMEOUT
  400: ColumnarUnavailableError, // BROKER_TIMEOUT
  410: ColumnarUnavailableError, // BROKER_RESOURCE_MISSING
  427: ColumnarUnavailableError, // SERVER_NOT_RESPONDING
  503: ColumnarUnavailableError, // QUERY_CANCELLATION
};

/** HTTP statuses of the broker. */
const STATUSES: Readonly<Record<number, ColumnarErrorClass>> = {
  400: ColumnarQueryError,
  401: ColumnarAuthenticationError,
  403: ColumnarAuthenticationError,
  429: ColumnarQuotaError,
  502: ColumnarUnavailableError,
  503: ColumnarUnavailableError,
  504: ColumnarUnavailableError,
};

/**
 * An Apache Pinot cluster over its broker's SQL API (`POST /query/sql`), through the
 * `HttpClient` of `@leyyo/http`: `PinotDatabase.create('metrics').pinot({ url }).attach()`. The
 * application attaches an http-client provider (`@leyyo/http-axios`). Pinot's SQL API takes no
 * parameters, and Pinot loads rows through its own ingestion, so both are refused.
 */
export class PinotDatabase extends ColumnarDatabase<HttpClient> {
  override readonly hasParams = false;
  override readonly hasInsert = false;
  private readonly _options: PinotOptions;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a Pinot database. */
  static create(name?: string): PinotSetup {
    return new PinotSetup(name, (o, n) => new PinotDatabase(n, o), ['pinot']);
  }

  protected constructor(name: string | undefined, options: Readonly<PinotSetupOptions>) {
    super('pinot', name);
    // attach() checks that .pinot(...) was called.
    this._options = options.pinot ?? { url: '' };
    this._timeoutMs = options.columnar?.queryTimeoutMs;
  }

  protected async open(): Promise<HttpClient> {
    const { url, timeoutMs, tokenProvider, basicAuth, headers } = this._options;
    const client = new HttpClient({
      baseUrl: url,
      // A third party: no correlation id, no baggage, credentials only when they are given.
      shouldSendCorrelationId: false,
      shouldPropagate: false,
      shouldSendToken: tokenProvider !== undefined || basicAuth !== undefined,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(tokenProvider === undefined ? {} : { tokenProvider }),
      ...(basicAuth === undefined ? {} : { basicAuth }),
      ...(headers === undefined ? {} : { headers }),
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
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientNetworkError) {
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
    const options = {
      ...this._options.queryOptions,
      ...(this._timeoutMs === undefined ? {} : { timeoutMs: this._timeoutMs }),
    };
    const queryOptions = Object.entries(options)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(';');
    const response = await native.post<PinotAnswer | undefined>('query/sql', {
      sql,
      ...(queryOptions === '' ? {} : { queryOptions }),
    });
    const answer = response.body ?? {};
    const failure = answer.exceptions?.[0];
    if (failure !== undefined) {
      const cls =
        (failure.errorCode === undefined ? undefined : CODES[failure.errorCode]) ??
        ColumnarDatabaseError;
      throw cls.from(failure, { database: this.name, op });
    }
    const names = answer.resultTable?.dataSchema?.columnNames ?? [];
    const rows = (answer.resultTable?.rows ?? []).map((r) => {
      const row: Record<string, unknown> = {};
      names.forEach((name, index) => {
        row[name] = r[index];
      });
      return row as R;
    });
    return { rows };
  }
}
