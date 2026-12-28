import {
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import type { BasicAuthProvider, BasicCredentials, TokenProvider } from '@leyyo/http';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarPinotConfig`, its token in `.configure(...)`. */
export const COLUMNAR_PINOT_CONFIG = FQN.of('ColumnarPinotConfig');

/**
 * The options of a Pinot connection as its config carries them: the broker, the user of Basic
 * auth and the timeouts. A token, credentials read late, headers and the query options only the
 * options give (`ColumnarPinotOptions`).
 */
export interface ColumnarPinotConf extends ColumnarOptions {
  /** The address of a broker: `http://pinot-broker:8099`. */
  readonly url: string;
  /** The user of Basic auth (the cluster's basic security); none when missing. */
  readonly user?: string | undefined;
  /** The password of Basic auth. */
  readonly password?: string | undefined;
  /**
   * How long one call may take, reading its answer too; 5 minutes when missing, `0` without a
   * limit of the driver (the client's provider still limits the wait for the headers).
   */
  readonly timeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660), given to the
   * `HttpClient`: off loopback the `url` must be `https://` unless the connection has
   * `insecure: { reason }`. The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/** The options of a Pinot connection: those of the config, and what only code can give. */
export interface ColumnarPinotOptions extends ColumnarPinotConf {
  /** Gives the bearer token of every request, when the cluster takes one; not with Basic auth. */
  readonly tokenProvider?: TokenProvider | undefined;
  /**
   * The credentials of Basic auth, or a function that gives them for every request; instead of
   * `user` and `password`, and it wins over them.
   */
  readonly basicAuth?: BasicCredentials | BasicAuthProvider | undefined;
  /** Headers of every request; never `Authorization`. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Query options of every statement (`useMultistageEngine`, ...), sent as `key=value;...`. */
  readonly queryOptions?: Readonly<Record<string, string | number | boolean>> | undefined;
}

/**
 * The config of a Pinot connection, `COLUMNAR_PINOT_*`, read only when a connection uses it
 * (`.configure(COLUMNAR_PINOT_CONFIG)`). The broker's SQL API has no client library reading the
 * environment, so there are no aliases.
 */
@Config(COLUMNAR_PINOT_CONFIG, {
  prefix: 'COLUMNAR_PINOT',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarPinotConfig implements ColumnarPinotConf {
  /** `COLUMNAR_PINOT_URL`: the address of a broker. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  url!: string;
  /** `COLUMNAR_PINOT_USER`: the user of Basic auth; none when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  user: string | undefined;
  /** `COLUMNAR_PINOT_PASSWORD`: the password of Basic auth. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `COLUMNAR_PINOT_TIMEOUT_MS`: how long one call may take, its answer too; 5 minutes when missing. */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /** `COLUMNAR_PINOT_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /**
   * `COLUMNAR_PINOT_QUERY_TIMEOUT_MS`: the `timeoutMs` query option, never longer than `timeoutMs`;
   * the broker's own when missing.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_PINOT_MAX_RESPONSE_BYTES`: the most bytes of an answer read whole; a larger one fails
   * with `ColumnarQueryError`; 64 MiB when missing, no limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  maxResponseBytes: number | undefined;
  /**
   * `COLUMNAR_PINOT_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
