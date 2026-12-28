import {
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarClickhouseConfig`, its token in `.configure(...)`. */
export const COLUMNAR_CLICKHOUSE_CONFIG = FQN.of('ColumnarClickhouseConfig');

/**
 * The options of a ClickHouse database. The other options of `@clickhouse/client` (TLS,
 * compression, `clickhouse_settings`, keep-alive, headers) go to `.native(...)`.
 */
export interface ColumnarClickhouseOptions extends ColumnarOptions {
  /** The URL of the HTTP interface, e.g. `https://ch.example:8443`. */
  readonly url: string;
  /** The user; the server's `default` when missing. */
  readonly user?: string | undefined;
  /** The password of the user. */
  readonly password?: string | undefined;
  /** The database of the statements; the user's default when missing. */
  readonly database?: string | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * `url` must be `https://` with the certificate verified unless the connection has
   * `insecure: { reason }`. The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a ClickHouse database, `COLUMNAR_CLICKHOUSE_*`, read only when a connection uses it
 * (`.configure(COLUMNAR_CLICKHOUSE_CONFIG)`). `@clickhouse/client` reads no environment variable,
 * so there are no aliases.
 */
@Config(COLUMNAR_CLICKHOUSE_CONFIG, {
  prefix: 'COLUMNAR_CLICKHOUSE',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarClickhouseConfig implements ColumnarClickhouseOptions {
  /** `COLUMNAR_CLICKHOUSE_URL`: the URL of the HTTP interface. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  url!: string;
  /** `COLUMNAR_CLICKHOUSE_USER`: the user; the server's `default` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  user: string | undefined;
  /** `COLUMNAR_CLICKHOUSE_PASSWORD`: the password of the user. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `COLUMNAR_CLICKHOUSE_DATABASE`: the database of the statements; the user's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  database: string | undefined;
  /** `COLUMNAR_CLICKHOUSE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `COLUMNAR_CLICKHOUSE_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing, no
   * limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_CLICKHOUSE_CANCEL_TIMEOUT_MS`: how long the `KILL QUERY` of a statement the client gave
   * up on may take; 5 s when missing, no limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  cancelTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_CLICKHOUSE_EAGER`: the connection opens at start; off when missing (it opens on its
   * first call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
