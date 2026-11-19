import { DeveloperError, logger, type HookSet } from '@leyyo/core';
import { BigQuery, type BigQueryOptions, type Query } from '@google-cloud/bigquery';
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
import { ColumnarBigqueryConfig, type ColumnarBigqueryOptions } from './config/bigquery.config.ts';

/**
 * The library's own options of `.native(...)`: the BigQuery client's options (`credentials`,
 * `keyFilename`, retries, `userAgent`, ...). The project, the endpoint and the location are the
 * options'.
 */
export type ColumnarBigqueryNative = Omit<
  BigQueryOptions,
  'projectId' | 'apiEndpoint' | 'location'
>;

/**
 * The setup of `ColumnarBigquery`: `.configure(...)`, `.native(...)` with the client options of
 * BigQuery, `.attach()`.
 */
export class ColumnarBigquerySetup extends ColumnarSetup<
  ColumnarBigquery,
  ColumnarBigqueryOptions,
  ColumnarBigqueryOptions,
  ColumnarBigqueryNative
> {}

const log = logger.named('leyyo.columnar.ColumnarBigquery');

/** The keys of the client's options that the options of the connection set. */
const OWN_KEYS = ['projectId', 'apiEndpoint', 'location'] as const;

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
  timeout: ColumnarTimeoutError,
  stopped: ColumnarTimeoutError,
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
  504: ColumnarTimeoutError,
};

/** Messages of the auth library when no credentials are found or they are refused. */
const AUTH_MESSAGES = [/could not load the default credentials/i, /invalid_grant/i];

/**
 * A BigQuery project: `ColumnarBigquery.create().configure(COLUMNAR_BIGQUERY_CONFIG).attach()`
 * reads `COLUMNAR_BIGQUERY_*`, `.configure({ projectId, location, dataset })` takes the options.
 * Statements run as query jobs and are awaited; parameters are `@name` (an object) or `?` (an
 * array). `insert` streams the rows into a table (`table` in the default dataset,
 * `dataset.table` or `project.dataset.table`).
 */
export class ColumnarBigquery extends ColumnarBase<BigQuery, ColumnarBigqueryOptions> {
  private readonly _library: ColumnarBigqueryNative;

  /** The setup of a BigQuery database. */
  static create(name?: string): ColumnarBigquerySetup {
    return new ColumnarBigquerySetup(
      name,
      (settings, n, library, hooks) => new ColumnarBigquery(n, settings, library, hooks),
      ColumnarBigqueryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarBigqueryOptions, ColumnarBigqueryOptions>,
    library: ColumnarBigqueryNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('bigquery', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /** Creates the client and runs a query; the options win over `.native(...)`. */
  protected async open(): Promise<BigQuery> {
    const options = this.resolved();
    const own: BigQueryOptions = {};
    for (const key of OWN_KEYS) {
      const value = options[key];
      if (value === undefined) {
        continue;
      }
      if ((this._library as BigQueryOptions)[key] !== undefined) {
        log.warn(`${key} of .native(...) is overridden by the options`, { database: this.name });
      }
      own[key] = value;
    }
    const native = new BigQuery({ ...this._library, ...own });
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

  /**
   * BigQuery takes the parts of the name through its API, never in a statement: any dotted parts (a
   * project id has dashes), with backticks around them or not; `append` checks how many there are.
   */
  protected override readonly tableNamePattern: RegExp = /^[^.]+(?:\.[^.]+)*$/;

  protected async append(
    native: BigQuery,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    const parts = table.replaceAll('`', '').split('.');
    const { dataset: defaultDataset } = this.resolved();
    if (parts.length === 1 && defaultDataset !== undefined) {
      parts.unshift(defaultDataset);
    }
    if (parts.length < 2 || parts.length > 3) {
      throw new DeveloperError(
        'leyyo.columnar.bigquery.table-name',
        'A BigQuery table is `dataset.table` or `project.dataset.table`, or `table` with a default dataset',
        {
          database: this.name,
          table,
          hint: 'BigQuery loads rows into a table of a dataset; a table name without one needs the default dataset of the connection.',
          fix: `Name the table as dataset.table or project.dataset.table in insert(...) on the "${this.name}" connection.\nOr set the default dataset: .configure({ ..., dataset: 'analytics' }) or COLUMNAR_BIGQUERY_DATASET.`,
        },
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
      if (this.isNetworkCode(e.code)) {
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
    const { location, dataset } = this.resolved();
    const queryTimeoutMs = this.queryLimitMs;
    const [job] = await native.createQueryJob({
      ...query,
      ...(location === undefined ? {} : { location }),
      ...(dataset === undefined
        ? {}
        : { defaultDataset: { projectId: native.projectId, datasetId: dataset } }),
      ...(queryTimeoutMs === undefined ? {} : { jobTimeoutMs: queryTimeoutMs }),
    });
    // INT64 comes back as a string, as in every driver: a number above 2^53 would lose digits.
    const [rows, , response] = await job.getQueryResults({
      wrapIntegers: { integerTypeCastFunction: (value: string): string => value },
    });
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
