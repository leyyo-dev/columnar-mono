import { BigQuery, type BigQueryOptions, type Query } from '@google-cloud/bigquery';
import { DeveloperError } from '@leyyo/core';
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

/** The options of `.bigquery(...)`: the client's own, with the location of the jobs. */
export interface BigqueryOptions extends BigQueryOptions {
  /** Where the jobs run (`EU`, `us-central1`, ...); BigQuery's default when missing. */
  readonly location?: string;
  /**
   * The dataset of tables named without one, in statements and in `insert`; without it every
   * table is `dataset.table`.
   */
  readonly dataset?: string;
}

/** Options a BigQuery setup collects, by setup method. */
export interface BigquerySetupOptions extends ColumnarSetupOptions {
  readonly bigquery?: BigqueryOptions;
}

/** The setup of `BigqueryDatabase`: `.columnar(...)`, `.bigquery(...)`, `.attach()`. */
export class BigquerySetup extends ColumnarSetup<BigqueryDatabase, BigquerySetupOptions> {
  /**
   * The options of the BigQuery client (`projectId`, `keyFilename`, `credentials`,
   * `apiEndpoint`, ...), the `location` of the jobs and the default `dataset`; required. Without credentials the client
   * uses Application Default Credentials.
   */
  bigquery(options: BigqueryOptions): this {
    return this.set('bigquery', options);
  }
}

/** The reasons of BigQuery errors (`errors[].reason`) and their classes. */
const REASONS: Readonly<Record<string, ColumnarErrorClass>> = {
  invalidQuery: ColumnarQueryError,
  invalid: ColumnarQueryError,
  notFound: ColumnarQueryError,
  duplicate: ColumnarQueryError,
  accessDenied: ColumnarAuthenticationError,
  authError: ColumnarAuthenticationError,
  unauthorized: ColumnarAuthenticationError,
  quotaExceeded: ColumnarQuotaError,
  rateLimitExceeded: ColumnarQuotaError,
  resourcesExceeded: ColumnarQuotaError,
  billingTierLimitExceeded: ColumnarQuotaError,
  responseTooLarge: ColumnarQuotaError,
  backendError: ColumnarUnavailableError,
  internalError: ColumnarUnavailableError,
  jobBackendError: ColumnarUnavailableError,
  jobInternalError: ColumnarUnavailableError,
  tableUnavailable: ColumnarUnavailableError,
  timeout: ColumnarUnavailableError,
  stopped: ColumnarUnavailableError,
};

/** HTTP statuses of the API, when an error has no reason. */
const STATUSES: Readonly<Record<number, ColumnarErrorClass>> = {
  400: ColumnarQueryError,
  401: ColumnarAuthenticationError,
  403: ColumnarAuthenticationError,
  404: ColumnarQueryError,
  429: ColumnarQuotaError,
  500: ColumnarUnavailableError,
  502: ColumnarUnavailableError,
  503: ColumnarUnavailableError,
  504: ColumnarUnavailableError,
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

/** Messages of the auth library when no credentials are found or they are refused. */
const AUTH_MESSAGES = [/could not load the default credentials/i, /invalid_grant/i];

/**
 * A BigQuery project: `BigqueryDatabase.create('dwh').bigquery({ projectId, location }).attach()`.
 * Statements run as query jobs and are awaited; parameters are `@name` (an object) or `?` (an
 * array). `insert` streams the rows into a table (`table` in the default dataset,
 * `dataset.table` or `project.dataset.table`).
 */
export class BigqueryDatabase extends ColumnarDatabase<BigQuery> {
  private readonly _options: BigqueryOptions;
  private readonly _timeoutMs: number | undefined;

  /** The setup of a BigQuery database. */
  static create(name?: string): BigquerySetup {
    return new BigquerySetup(name, (o, n) => new BigqueryDatabase(n, o), ['bigquery']);
  }

  protected constructor(name: string | undefined, options: Readonly<BigquerySetupOptions>) {
    super('bigquery', name);
    // attach() checks that .bigquery(...) was called.
    this._options = options.bigquery ?? {};
    this._timeoutMs = options.columnar?.queryTimeoutMs;
  }

  protected async open(): Promise<BigQuery> {
    // location and dataset belong to the jobs, not to the client.
    const options: BigqueryOptions = { ...this._options };
    delete (options as { location?: string }).location;
    delete (options as { dataset?: string }).dataset;
    const native = new BigQuery(options);
    await this._query(native, { query: 'SELECT 1' });
    return native;
  }

  protected shut(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected run<R>(
    native: BigQuery,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    return this._query<R>(native, {
      query: sql,
      ...(params === undefined ? {} : { params: params as Query['params'] & object }),
    });
  }

  protected async append(
    native: BigQuery,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    const parts = table.replaceAll('`', '').split('.');
    if (parts.length === 1 && this._options.dataset !== undefined) {
      parts.unshift(this._options.dataset);
    }
    if (parts.length < 2 || parts.length > 3) {
      throw new DeveloperError(
        'leyyo.columnar.bigquery.table-name',
        'A BigQuery table is `dataset.table` or `project.dataset.table`, or `table` with a default dataset',
        { database: this.name, table },
      );
    }
    const [tableId = '', datasetId = '', projectId] = parts.reverse();
    const dataset = native.dataset(datasetId, projectId === undefined ? {} : { projectId });
    await dataset.table(tableId).insert([...rows]);
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (typeof e !== 'object' || e === null) {
      return undefined;
    }
    if ('name' in e && e.name === 'PartialFailureError') {
      // Rows the table refused: their values do not fit its schema.
      return ColumnarQueryError;
    }
    const reason = this._reasonOf(e);
    const byReason = reason === undefined ? undefined : REASONS[reason];
    if (byReason !== undefined) {
      return byReason;
    }
    if ('code' in e) {
      if (typeof e.code === 'number') {
        return STATUSES[e.code];
      }
      if (typeof e.code === 'string' && NETWORK_CODES.has(e.code)) {
        return ColumnarUnavailableError;
      }
    }
    if (e instanceof Error && AUTH_MESSAGES.some((i) => i.test(e.message))) {
      return ColumnarAuthenticationError;
    }
    return undefined;
  }

  /** Runs a query job and waits for its rows. */
  private async _query<R>(native: BigQuery, query: Query): Promise<ColumnarResult<R>> {
    const { location, dataset } = this._options;
    const [job] = await native.createQueryJob({
      ...query,
      ...(location === undefined ? {} : { location }),
      ...(dataset === undefined
        ? {}
        : { defaultDataset: { projectId: native.projectId, datasetId: dataset } }),
      ...(this._timeoutMs === undefined ? {} : { jobTimeoutMs: this._timeoutMs }),
    });
    const [rows, , response] = await job.getQueryResults();
    const affected = response?.numDmlAffectedRows;
    return affected === undefined
      ? { rows: rows as R[] }
      : { rows: rows as R[], affected: Number(affected) };
  }

  /** The reason of the first inner error of a Google API error. */
  private _reasonOf(e: object): string | undefined {
    if (!('errors' in e) || !Array.isArray(e.errors)) {
      return undefined;
    }
    const first: unknown = e.errors[0];
    if (typeof first !== 'object' || first === null || !('reason' in first)) {
      return undefined;
    }
    return typeof first.reason === 'string' ? first.reason : undefined;
  }
}
