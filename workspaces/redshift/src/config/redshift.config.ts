import { Alias, Config, Field, Sealed, Secret } from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import type { ColumnarRedshiftMode } from '../columnar-redshift-mode.ts';

/** The FQN of `ColumnarRedshiftConfig`, its token in `.configure(...)`. */
export const COLUMNAR_REDSHIFT_CONFIG = 'leyyo.columnar.redshift.ColumnarRedshiftConfig';

/**
 * The options of a Redshift connection. `mode` says how it talks to the database: the PostgreSQL
 * protocol (`cluster`: `host`, `port`, `user`, `password`, `ssl`) or the Redshift Data API
 * (`data-api`: `workgroupName` or `clusterIdentifier`, `secretArn` or `dbUser`, `region`,
 * `endpoint`, `pollIntervalMs`). The other options of pg's pool and of the AWS client
 * (credentials, TLS objects, pool sizes) go to `.native({ pool, dataApi })`.
 */
export interface ColumnarRedshiftOptions extends ColumnarOptions {
  /** How the connection talks to the database; `cluster` when missing. */
  readonly mode?: ColumnarRedshiftMode | undefined;
  /** The database, in both modes. */
  readonly database: string;
  /** `cluster`: the host of the cluster or the workgroup. */
  readonly host?: string | undefined;
  /** `cluster`: the port; 5439 when missing. */
  readonly port?: number | undefined;
  /** `cluster`: the user. */
  readonly user?: string | undefined;
  /** `cluster`: the password of the user. */
  readonly password?: string | undefined;
  /** `cluster`: whether to connect with TLS; pg's default (none) when missing. */
  readonly ssl?: boolean | undefined;
  /** `data-api`: the workgroup of Redshift Serverless; or `clusterIdentifier`. */
  readonly workgroupName?: string | undefined;
  /** `data-api`: the provisioned cluster; or `workgroupName`. */
  readonly clusterIdentifier?: string | undefined;
  /** `data-api`: the secret of Secrets Manager with the user and password; or `dbUser`. */
  readonly secretArn?: string | undefined;
  /** `data-api`: the user of a provisioned cluster, with temporary credentials through IAM. */
  readonly dbUser?: string | undefined;
  /** `data-api`: the AWS region; the SDK's own (the profile) when missing. */
  readonly region?: string | undefined;
  /** `data-api`: another endpoint of the Data API. */
  readonly endpoint?: string | undefined;
  /** `data-api`: how often a running statement is asked for its status; 100 ms, up to 1 s. */
  readonly pollIntervalMs?: number | undefined;
  /**
   * `cluster`: how long getting a connection of the pool may take (pg's
   * `connectionTimeoutMillis`); 10 seconds when missing, `0` waits without a limit.
   */
  readonly connectTimeoutMs?: number | undefined;
}

/**
 * The config of a Redshift connection, `COLUMNAR_REDSHIFT_*`, read only when a connection uses it
 * (`.configure(COLUMNAR_REDSHIFT_CONFIG)`). Redshift is not a PostgreSQL server, so pg's `PG*`
 * variables are no aliases; the AWS SDK's own are: `AWS_REGION`, and
 * `AWS_ENDPOINT_URL_REDSHIFT_DATA` or `AWS_ENDPOINT_URL`.
 */
@Config(COLUMNAR_REDSHIFT_CONFIG, {
  prefix: 'COLUMNAR_REDSHIFT',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarRedshiftConfig implements ColumnarRedshiftOptions {
  /** `COLUMNAR_REDSHIFT_MODE`: `cluster` or `data-api`; `cluster` when missing. */
  @Field('leyyo.columnar.redshift.ColumnarRedshiftMode | undefined') @Sealed() mode:
    ColumnarRedshiftMode | undefined;
  /** `COLUMNAR_REDSHIFT_DATABASE`: the database. */
  @Field('leyyo.core.PlainText') @Sealed() database!: string;
  /** `COLUMNAR_REDSHIFT_HOST`: the host of the cluster or the workgroup. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() host: string | undefined;
  /** `COLUMNAR_REDSHIFT_PORT`: the port; 5439 when missing. */
  @Field('leyyo.core.Integer | undefined') @Sealed() port: number | undefined;
  /** `COLUMNAR_REDSHIFT_USER`: the user. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() user: string | undefined;
  /** `COLUMNAR_REDSHIFT_PASSWORD`: the password of the user. */
  @Field('leyyo.core.PlainText | undefined') @Secret() @Sealed() password: string | undefined;
  /** `COLUMNAR_REDSHIFT_SSL`: whether to connect with TLS. */
  @Field('boolean | undefined') @Sealed() ssl: boolean | undefined;
  /** `COLUMNAR_REDSHIFT_WORKGROUP_NAME`: the workgroup of Redshift Serverless. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() workgroupName: string | undefined;
  /** `COLUMNAR_REDSHIFT_CLUSTER_IDENTIFIER`: the provisioned cluster. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() clusterIdentifier: string | undefined;
  /** `COLUMNAR_REDSHIFT_SECRET_ARN`: the secret with the user and password. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() secretArn: string | undefined;
  /** `COLUMNAR_REDSHIFT_DB_USER`: the user of a provisioned cluster, through IAM. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() dbUser: string | undefined;
  /** `COLUMNAR_REDSHIFT_REGION`, or `AWS_REGION`. */
  @Field('leyyo.core.PlainText | undefined') @Alias('AWS_REGION') @Sealed() region:
    string | undefined;
  /** `COLUMNAR_REDSHIFT_ENDPOINT`, or `AWS_ENDPOINT_URL_REDSHIFT_DATA`, `AWS_ENDPOINT_URL`. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('AWS_ENDPOINT_URL_REDSHIFT_DATA', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `COLUMNAR_REDSHIFT_POLL_INTERVAL_MS`: how often a running statement is asked for its status. */
  @Field('leyyo.core.Integer | undefined') pollIntervalMs: number | undefined;
  /**
   * `COLUMNAR_REDSHIFT_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing,
   * `0` without a limit (cluster mode; the Data API always stops polling at 5 minutes).
   */
  @Field('leyyo.core.Integer | undefined') queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_REDSHIFT_CONNECT_TIMEOUT_MS`: `cluster`, how long getting a connection may take;
   * 10 seconds when missing, `0` without a limit.
   */
  @Field('leyyo.core.Integer | undefined') connectTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_REDSHIFT_CANCEL_TIMEOUT_MS`: `data-api`, how long the cancel of a statement the
   * polling gave up on may take; 5 s when missing, no limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined') cancelTimeoutMs: number | undefined;
}
