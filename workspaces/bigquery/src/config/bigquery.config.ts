import {
  Config,
  Field,
  Sealed,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { gcpCredentials, type GcpCredentialsOptions } from '@leyyo/cloud-gcp';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarBigqueryConfig`, its token in `.configure(...)`. */
export const COLUMNAR_BIGQUERY_CONFIG = FQN.of('ColumnarBigqueryConfig');

/**
 * The options of a BigQuery database: the project and the credentials of `@leyyo/cloud-gcp` (a
 * credentials JSON, a service account to act as; Application Default Credentials without them),
 * and those of BigQuery. A login of its own (`authClient`, `credentials`, `keyFilename`) and the
 * other options of the client go to `.native(...)`.
 */
export interface ColumnarBigqueryOptions extends ColumnarOptions, GcpCredentialsOptions {
  /** Where the jobs run (`EU`, `us-central1`, ...); BigQuery's default when missing. */
  readonly location?: string | undefined;
  /**
   * The dataset of tables named without one, in statements and in `insert`; without it every
   * table is `dataset.table`.
   */
  readonly dataset?: string | undefined;
  /** Another endpoint, e.g. the emulator's `http://localhost:9050`; Google's when missing. */
  readonly apiEndpoint?: string | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback an
   * `apiEndpoint` must be `https://` unless the connection has `insecure: { reason }`; the
   * emulator on loopback needs none. The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a BigQuery database, `COLUMNAR_BIGQUERY_*`, read only when a connection uses it
 * (`.configure(COLUMNAR_BIGQUERY_CONFIG)`). The credential fields come from `@leyyo/cloud-gcp`:
 * `COLUMNAR_BIGQUERY_PROJECT_ID` (else `GOOGLE_CLOUD_PROJECT`), `_CREDENTIALS_JSON`,
 * `_IMPERSONATE_SERVICE_ACCOUNT`.
 */
@Config(COLUMNAR_BIGQUERY_CONFIG, {
  prefix: 'COLUMNAR_BIGQUERY',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarBigqueryConfig
  extends gcpCredentials.fieldsOf(Object)
  implements ColumnarBigqueryOptions
{
  /** `COLUMNAR_BIGQUERY_LOCATION`: where the jobs run; BigQuery's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  location: string | undefined;
  /** `COLUMNAR_BIGQUERY_DATASET`: the dataset of tables named without one. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  dataset: string | undefined;
  /** `COLUMNAR_BIGQUERY_API_ENDPOINT`: another endpoint, e.g. the emulator's; Google's when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiEndpoint: string | undefined;
  /** `COLUMNAR_BIGQUERY_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `COLUMNAR_BIGQUERY_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing, no
   * limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_BIGQUERY_EAGER`: the connection opens at start; off when missing (it opens on its
   * first call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
