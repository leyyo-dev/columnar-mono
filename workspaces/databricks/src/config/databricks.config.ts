import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarDatabricksConfig`, its token in `.configure(...)`. */
export const COLUMNAR_DATABRICKS_CONFIG = FQN.of('ColumnarDatabricksConfig');

/**
 * The options of a Databricks connection as its config carries them: the warehouse, the token and
 * the catalog and schema of the session. The Spark configuration of the session only the options
 * give (`ColumnarDatabricksOptions`); OAuth and the other options of `@databricks/sql` go to
 * `.native(...)`.
 */
export interface ColumnarDatabricksConf extends ColumnarOptions {
  /** The host of the workspace, e.g. `dbc-a1b2c3d4-e5f6.cloud.databricks.com`. */
  readonly host: string;
  /** The HTTP path of the SQL warehouse or cluster, e.g. `/sql/1.0/warehouses/abc123`. */
  readonly path: string;
  /** A personal access token; without it `.native(...)` gives the authentication. */
  readonly token?: string | undefined;
  /** The catalog of the session; the workspace's default when missing. */
  readonly catalog?: string | undefined;
  /** The schema of the session; the catalog's default when missing. */
  readonly schema?: string | undefined;
}

/** The options of a Databricks connection: those of the config, and what only code can give. */
export interface ColumnarDatabricksOptions extends ColumnarDatabricksConf {
  /** Spark configuration of the session (`TIMEZONE`, ...). */
  readonly configuration?: Readonly<Record<string, string>> | undefined;
}

/**
 * The config of a Databricks connection, `COLUMNAR_DATABRICKS_*`, read only when a connection uses
 * it (`.configure(COLUMNAR_DATABRICKS_CONFIG)`). `@databricks/sql` reads no environment variable,
 * so there are no aliases.
 */
@Config(COLUMNAR_DATABRICKS_CONFIG, {
  prefix: 'COLUMNAR_DATABRICKS',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarDatabricksConfig implements ColumnarDatabricksConf {
  /** `COLUMNAR_DATABRICKS_HOST`: the host of the workspace. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  host!: string;
  /** `COLUMNAR_DATABRICKS_PATH`: the HTTP path of the SQL warehouse or cluster. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  path!: string;
  /** `COLUMNAR_DATABRICKS_TOKEN`: a personal access token. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  token: string | undefined;
  /** `COLUMNAR_DATABRICKS_CATALOG`: the catalog; the workspace's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  catalog: string | undefined;
  /** `COLUMNAR_DATABRICKS_SCHEMA`: the schema; the catalog's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  schema: string | undefined;
  /**
   * `COLUMNAR_DATABRICKS_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing, no
   * limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_DATABRICKS_EAGER`: the connection opens at start; off when missing (it opens on its
   * first call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
