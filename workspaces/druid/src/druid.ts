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
import { HttpClient, HttpClientNetworkError, HttpClientTimeoutError } from '@leyyo/http';
import {
  ColumnarDruidConfig,
  type ColumnarDruidConf,
  type ColumnarDruidOptions,
} from './config/druid.config.ts';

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
    } = this.resolved();
    const basicAuth =
      given ?? (user === undefined ? undefined : { user, password: password ?? '' });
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
        {
          database: this.name,
          hint: 'Druid SQL binds parameters by position (?); it has no named placeholders.',
          fix: "Write the placeholders as ? and pass an array in their order: execute('SELECT * FROM events WHERE kind = ? AND __time > ?', [kind, since]).",
        },
      );
    }
    const queryTimeoutMs = this.queryTimeoutMs;
    const context = {
      ...this.resolved().context,
      ...(queryTimeoutMs === undefined ? {} : { timeout: queryTimeoutMs }),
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
    if (e instanceof HttpClientTimeoutError) {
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
        database: this.name,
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
}
