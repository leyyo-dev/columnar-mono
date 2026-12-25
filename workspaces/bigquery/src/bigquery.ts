import { DeveloperError, logger, timeLimits, transportPolicy, type HookSet } from '@leyyo/core';
// Types only: the library is loaded when the connection opens (`open`).
import type { BigQuery, BigQueryOptions, Job, Query } from '@google-cloud/bigquery';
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
import { gcpCredentials } from '@leyyo/cloud-gcp';
import { ColumnarBigqueryConfig, type ColumnarBigqueryOptions } from './config/bigquery.config.ts';

/**
 * The library's own options of `.native(...)`: the BigQuery client's options (a login of its own
 * with `authClient`, `credentials` or `keyFilename`, retries, `userAgent`, ...). The project, the
 * endpoint and the location are the options'.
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

/** How much longer than `queryTimeoutMs`, the limit of the job on the server, an answer may take. */
const ANSWER_MARGIN_MS = 5000;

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

/**
 * Messages of a statement stopped for another that changed the same table at the same time; they
 * come with the reason `invalidQuery`, so they are checked first.
 */
const CONFLICT_MESSAGES = [
  /could not serialize access to (table|partition)/i,
  /aborted due to (a )?concurrent update/i,
];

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
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: ColumnarBigqueryOptions): ColumnarBigqueryOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports another endpoint (`apiEndpoint`) to the transport policy of
   * `@leyyo/core` (common-1660): an `http://` one (the emulator) goes only on loopback or with an
   * exception (`insecure`). Google's own endpoint, the default, is `https://` and not reported.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: ColumnarBigqueryOptions): void {
    const endpoint = options.apiEndpoint;
    if (endpoint === undefined || endpoint === '') {
      return;
    }
    transportPolicy.check({
      kind: 'bigquery',
      name: this.name,
      address: endpoint,
      // The client takes an endpoint without a scheme as https.
      tls: /^http:/i.test(endpoint) ? 'none' : 'verified',
      // The client sends a Google token with every request.
      hasCredentials: true,
      insecure: options.insecure,
      setting:
        'COLUMNAR_BIGQUERY_API_ENDPOINT (https://, or the emulator on loopback), or COLUMNAR_BIGQUERY_INSECURE_REASON',
    });
  }

  /**
   * Loads `@google-cloud/bigquery` (an application whose connection never opens never loads it),
   * creates the client and runs a query; the options win over `.native(...)`, but a login of
   * `.native(...)` (`authClient`, `credentials`, `keyFilename`) wins over the credential options of
   * `@leyyo/cloud-gcp`. Without either, the client takes Application Default Credentials.
   * @throws {DeveloperError} `leyyo.cloud.gcp.invalid-credentials` when the credentials JSON is not
   * a JSON object.
   */
  protected async open(): Promise<BigQuery> {
    const options = this.resolved();
    const own: BigQueryOptions = {};
    for (const key of OWN_KEYS) {
      const value = options[key];
      if (value === undefined) {
        continue;
      }
      if ((this._library as BigQueryOptions)[key] !== undefined) {
        log.warn('an option of .native(...) is overridden by the options', {
          option: key,
          database: this.name,
        });
      }
      own[key] = value;
    }
    const nativeAuth = (['authClient', 'credentials', 'keyFilename'] as const).filter(
      (key) => (this._library as BigQueryOptions)[key] !== undefined,
    );
    if (gcpCredentials.hasSource(options)) {
      if (nativeAuth.length > 0) {
        log.warn('the credential options are left out for the login of .native(...)', {
          option: nativeAuth.join(', '),
          database: this.name,
        });
      } else {
        const auth = await gcpCredentials.authOf(options);
        // The client of cloud-gcp's google-auth-library; BigQuery may bring another copy of the
        // library, whose classes are the same shape but not the same type.
        own.authClient = await auth.getClient();
      }
    }
    const { BigQuery } = await import('@google-cloud/bigquery');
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
          connection: this.name,
          driver: this.tech,
          table,
          hint: 'BigQuery loads rows into a table of a dataset; a table name without one needs the default dataset of the connection.',
          fix: `Name the table as dataset.table or project.dataset.table in insert(...) on the "${this.name}" connection.\nOr set the default dataset: .configure({ ..., dataset: 'analytics' }) or COLUMNAR_BIGQUERY_DATASET.`,
        },
      );
    }
    const [tableId = '', datasetId = '', projectId] = parts.reverse();
    const dataset = native.dataset(datasetId, projectId === undefined ? {} : { projectId });
    await this._within('insert', dataset.table(tableId).insert([...rows]));
  }

  /** Creates `leyyo_columnar_records` in the default dataset when it is missing. */
  protected override async prepareRecords(native: BigQuery): Promise<void> {
    await this.run(
      native,
      `CREATE TABLE IF NOT EXISTS ${this._recordsTable()} (\`key\` STRING NOT NULL, \`value\` STRING NOT NULL)`,
    );
  }

  protected override async readRecord(native: BigQuery, key: string): Promise<string | undefined> {
    const { rows } = await this.run<{ value: string }>(
      native,
      `SELECT \`value\` FROM ${this._recordsTable()} WHERE \`key\` = @key`,
      { key },
    );
    return rows[0]?.value;
  }

  /**
   * One DML statement each, whose count of changed rows tells whether it wrote. BigQuery has no
   * primary key, so the create is the hard part: an `INSERT` (and a `MERGE` with only an `INSERT`
   * clause) never conflicts with another statement, so two takers that both find the key missing
   * would both insert it. The create is therefore a `MERGE` that also has a `WHEN MATCHED ...
   * DELETE` clause, which never fires (the rows match on the key, so their keys never differ) but
   * makes the statement a mutating one. Mutating DML statements on one table run at most two at a
   * time, the rest queued; of two that ran at once and changed the same table, the later fails with
   * "Could not serialize access to table ... due to concurrent update" (a `ColumnarConflictError`,
   * so `false`) or is run again by BigQuery on the new data, where the key is matched and nothing
   * is inserted (`0`, so `false`). A multi-statement transaction would not help: BigQuery lets
   * transactions that only insert run side by side too. The `UPDATE` and the `DELETE` of a value
   * are mutating statements already. Without a count of changed rows (the emulator gives none) the
   * outcome is unknown, and that is never taken as written.
   */
  protected override async writeRecordIf(
    native: BigQuery,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    const table = this._recordsTable();
    if (expected === undefined) {
      if (next === undefined) {
        return (await this.readRecord(native, key)) === undefined;
      }
      const { affected } = await this.run(
        native,
        `MERGE ${table} AS r USING (SELECT @key AS \`key\`, @next AS \`value\`) AS s ON r.\`key\` = s.\`key\` ` +
          `WHEN MATCHED AND r.\`key\` <> s.\`key\` THEN DELETE ` +
          `WHEN NOT MATCHED THEN INSERT (\`key\`, \`value\`) VALUES (s.\`key\`, s.\`value\`)`,
        { key, next },
      );
      return affected === 1;
    }
    const { affected } =
      next === undefined
        ? await this.run(
            native,
            `DELETE FROM ${table} WHERE \`key\` = @key AND \`value\` = @expected`,
            { key, expected },
          )
        : await this.run(
            native,
            `UPDATE ${table} SET \`value\` = @next WHERE \`key\` = @key AND \`value\` = @expected`,
            { key, expected, next },
          );
    return affected === 1;
  }

  /**
   * `leyyo_columnar_records` in the default dataset of the connection, named with it (a statement of a
   * record never depends on the default dataset of the job).
   * @throws {DeveloperError} `leyyo.columnar.bigquery.records-dataset`.
   */
  private _recordsTable(): string {
    const { dataset } = this.resolved();
    if (dataset === undefined || dataset === '') {
      throw new DeveloperError(
        'leyyo.columnar.bigquery.records-dataset',
        'BigQuery keeps the records of a connection in its default dataset, and it has none',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'getRecord and setRecordIf keep their table, leyyo_columnar_records, in the default dataset of the connection.',
          fix: `Set the default dataset of the "${this.name}" connection: .configure({ ..., dataset: 'analytics' }) or COLUMNAR_BIGQUERY_DATASET.`,
        },
      );
    }
    return `\`${dataset.replaceAll('`', '')}.leyyo_columnar_records\``;
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (typeof e !== 'object' || e === null) {
      return undefined;
    }
    if ('name' in e && e.name === 'PartialFailureError') {
      // Rows the table refused: their values do not fit its schema.
      return ColumnarQueryError;
    }
    if (this._messagesOf(e).some((m) => CONFLICT_MESSAGES.some((i) => i.test(m)))) {
      return ColumnarConflictError;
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

  /**
   * Waits for a request at most `queryTimeoutMs` and `ANSWER_MARGIN_MS`: the library has no limit of
   * its own, so an endpoint that stays silent would hold the caller for good. The margin lets the
   * server's own timeout of the job (`jobTimeoutMs`) answer first.
   * @throws {ColumnarTimeoutError} When no answer came; an insert may still have been written.
   */
  private async _within<T>(op: string, request: Promise<T>): Promise<T> {
    const limitMs = this.queryLimitMs;
    if (limitMs !== undefined && (await timeLimits.outlasts(request, limitMs + ANSWER_MARGIN_MS))) {
      request.catch(() => undefined);
      throw new ColumnarTimeoutError({ connection: this.name, driver: this.tech, op });
    }
    return request;
  }

  /** Cancels a job its caller gave up on, within `cancelTimeoutMs`; never rejects. */
  private async _cancel(job: Job): Promise<void> {
    const limitMs = this.cancelLimitMs;
    try {
      const cancelling = job.cancel();
      if (limitMs !== undefined && (await timeLimits.outlasts(cancelling, limitMs))) {
        cancelling.catch(() => undefined);
        throw new ColumnarTimeoutError({ connection: this.name, driver: this.tech, op: 'cancel' });
      }
      await cancelling;
    } catch (e) {
      this.warnNotStopped(e, { jobId: job.id });
    }
  }

  /** Runs a query job and waits for its rows, within one limit; a job given up is cancelled. */
  private async _query<R>(native: BigQuery, query: Query): Promise<ColumnarResult<R>> {
    const { location, dataset } = this.resolved();
    const queryTimeoutMs = this.queryLimitMs;
    const creating = native.createQueryJob({
      ...query,
      ...(location === undefined ? {} : { location }),
      ...(dataset === undefined
        ? {}
        : { defaultDataset: { projectId: native.projectId, datasetId: dataset } }),
      ...(queryTimeoutMs === undefined ? {} : { jobTimeoutMs: queryTimeoutMs }),
    });
    const reading = creating.then(([job]) =>
      // INT64 comes back as a string, as in every driver: a number above 2^53 would lose digits.
      job.getQueryResults({
        wrapIntegers: { integerTypeCastFunction: (value: string): string => value },
      }),
    );
    const [rows, , response] = await this._within('execute', reading).catch((e: unknown) => {
      if (e instanceof ColumnarTimeoutError) {
        // Also a job that is made only later.
        void creating.then(
          ([job]) => this._cancel(job),
          () => undefined,
        );
      }
      throw e;
    });
    const affected = response?.numDmlAffectedRows;
    return affected === undefined
      ? { rows: rows as R[] }
      : { rows: rows as R[], affected: Number(affected) };
  }

  /** The message of an error and those of its inner errors (`errors[].message`). */
  private _messagesOf(e: object): string[] {
    const messages = 'message' in e && typeof e.message === 'string' ? [e.message] : [];
    if ('errors' in e && Array.isArray(e.errors)) {
      for (const inner of e.errors as unknown[]) {
        if (typeof inner === 'object' && inner !== null && 'message' in inner) {
          if (typeof inner.message === 'string') {
            messages.push(inner.message);
          }
        }
      }
    }
    return messages;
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
