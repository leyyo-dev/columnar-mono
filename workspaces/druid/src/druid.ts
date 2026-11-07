import { BaseError, DeveloperError } from '@leyyo/core';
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

/** The options of `.druid(...)`. */
export interface DruidOptions {
  /** The address of the router or a broker: `http://druid-router:8888`. */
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
  /** The query context of every statement (`priority`, `useCache`, ...). */
  readonly context?: Readonly<Record<string, unknown>>;
}

/** Options a Druid setup collects, by setup method. */
export interface DruidSetupOptions extends ColumnarSetupOptions {
  readonly druid?: DruidOptions;
}

/** The setup of `DruidDatabase`: `.columnar(...)`, `.druid(...)`, `.attach()`. */
export class DruidSetup extends ColumnarSetup<DruidDatabase, DruidSetupOptions> {
  /** Where the router or broker is and how to reach it; required. */
  druid(options: DruidOptions): this {
    return this.set('druid', options);
  }
}

/** A parameter of Druid's SQL API. */
interface DruidParameter {
  readonly type: string;
  readonly value: unknown;
}

/** The error categories of Druid (`category` of its error answer). */
const CATEGORIES: Readonly<Record<string, ColumnarErrorClass>> = {
  INVALID_INPUT: ColumnarQueryError,
  NOT_FOUND: ColumnarQueryError,
  UNSUPPORTED: ColumnarQueryError,
  UNAUTHORIZED: ColumnarAuthenticationError,
  FORBIDDEN: ColumnarAuthenticationError,
  CAPACITY_EXCEEDED: ColumnarQuotaError,
  TIMEOUT: ColumnarUnavailableError,
  CANCELED: ColumnarUnavailableError,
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
  504: ColumnarUnavailableError,
};

/**
 * An Apache Druid cluster over its SQL API (`POST /druid/v2/sql`), through the `HttpClient` of
 * `@leyyo/http`: `DruidDatabase.create('events').druid({ url }).attach()`. The application
 * attaches an http-client provider (`@leyyo/http-axios`). Parameters are positional, `?` (an
 * array). Druid loads rows through its own ingestion, so `insert` is refused.
 */
export class DruidDatabase extends ColumnarDatabase<HttpClient> {
  override readonly hasInsert = false;
  private readonly _options: DruidOptions;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a Druid database. */
  static create(name?: string): DruidSetup {
    return new DruidSetup(name, (o, n) => new DruidDatabase(n, o), ['druid']);
  }

  protected constructor(name: string | undefined, options: Readonly<DruidSetupOptions>) {
    super('druid', name);
    // attach() checks that .druid(...) was called.
    this._options = options.druid ?? { url: '' };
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
        { database: this.name },
      );
    }
    const context = {
      ...this._options.context,
      ...(this._timeoutMs === undefined ? {} : { timeout: this._timeoutMs }),
    };
    const response = await native.post<R[] | undefined>('druid/v2/sql', {
      query: sql,
      resultFormat: 'object',
      ...(params === undefined
        ? {}
        : { parameters: (params as readonly unknown[]).map((v) => this._parameterOf(v)) }),
      ...(Object.keys(context).length === 0 ? {} : { context }),
    });
    return { rows: response.body ?? [] };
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
    const category = this._categoryOf(e.sensitive['body']);
    const byCategory = category === undefined ? undefined : CATEGORIES[category];
    if (byCategory !== undefined) {
      return byCategory;
    }
    const status = e.params['status'];
    // Any other error status of the API is a failure of the database.
    return typeof status === 'number' ? (STATUSES[status] ?? ColumnarDatabaseError) : undefined;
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
      { database: this.name, type: value === null ? 'null' : typeof value },
    );
  }

  /** The `category` of Druid's error answer. */
  private _categoryOf(body: unknown): string | undefined {
    if (typeof body !== 'object' || body === null || !('category' in body)) {
      return undefined;
    }
    return typeof body.category === 'string' ? body.category : undefined;
  }
}
