import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarSnowflakeConfig`, its token in `.configure(...)`. */
export const COLUMNAR_SNOWFLAKE_CONFIG = FQN.of('ColumnarSnowflakeConfig');

/**
 * The options of a Snowflake connection. Other ways to log in (a private key, an OAuth token) and
 * the other options of snowflake-sdk go to `.native(...)`.
 */
export interface ColumnarSnowflakeOptions extends ColumnarOptions {
  /** The account identifier, e.g. `myorg-myaccount`. */
  readonly account: string;
  /** The user. */
  readonly user?: string | undefined;
  /** The password of the user. */
  readonly password?: string | undefined;
  /** The warehouse that runs the statements; the user's default when missing. */
  readonly warehouse?: string | undefined;
  /** The database of the session; the user's default when missing. */
  readonly database?: string | undefined;
  /** The schema of the session; the database's default when missing. */
  readonly schema?: string | undefined;
  /** The role of the session; the user's default when missing. */
  readonly role?: string | undefined;
  /** How to log in (`SNOWFLAKE`, `SNOWFLAKE_JWT`, `OAUTH`, ...); a password when missing. */
  readonly authenticator?: string | undefined;
}

/**
 * The config of a Snowflake connection, `COLUMNAR_SNOWFLAKE_*`, read only when a connection uses
 * it (`.configure(COLUMNAR_SNOWFLAKE_CONFIG)`). The driver gives snowflake-sdk every value itself,
 * so there are no aliases.
 */
@Config(COLUMNAR_SNOWFLAKE_CONFIG, {
  prefix: 'COLUMNAR_SNOWFLAKE',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarSnowflakeConfig implements ColumnarSnowflakeOptions {
  /** `COLUMNAR_SNOWFLAKE_ACCOUNT`: the account identifier. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  account!: string;
  /** `COLUMNAR_SNOWFLAKE_USER`: the user. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  user: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_PASSWORD`: the password of the user. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_WAREHOUSE`: the warehouse; the user's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  warehouse: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_DATABASE`: the database; the user's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  database: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_SCHEMA`: the schema; the database's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  schema: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_ROLE`: the role; the user's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  role: string | undefined;
  /** `COLUMNAR_SNOWFLAKE_AUTHENTICATOR`: how to log in; a password when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  authenticator: string | undefined;
  /**
   * `COLUMNAR_SNOWFLAKE_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing, no
   * limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_SNOWFLAKE_EAGER`: the connection opens at start; off when missing (it opens on its
   * first call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
