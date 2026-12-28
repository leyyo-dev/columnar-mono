import { Config, Field, Sealed } from '@leyyo/core';
import { columnarLimits, type ColumnarOptions } from '@leyyo/columnar';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarDuckdbConfig`, its token in `.configure(...)`. */
export const COLUMNAR_DUCKDB_CONFIG = FQN.of('ColumnarDuckdbConfig');

/**
 * The options of a DuckDB database. The configuration of DuckDB (`threads`, `memory_limit`, ...)
 * goes to `.native(...)`.
 */
export interface ColumnarDuckdbOptions extends ColumnarOptions {
  /** The path of the database file; `:memory:` for a database in memory. */
  readonly file: string;
  /** Opens the file for reading only; DuckDB's `access_mode` when given. */
  readonly isReadOnly?: boolean | undefined;
}

/**
 * The config of a DuckDB database, `COLUMNAR_DUCKDB_*`, read only when a connection uses it
 * (`.configure(COLUMNAR_DUCKDB_CONFIG)`). DuckDB reads no environment variable, so there are no
 * aliases.
 */
@Config(COLUMNAR_DUCKDB_CONFIG, {
  prefix: 'COLUMNAR_DUCKDB',
  onDemand: true,
  validate: (values) => columnarLimits.check(values),
})
export class ColumnarDuckdbConfig implements ColumnarDuckdbOptions {
  /** `COLUMNAR_DUCKDB_FILE`: the path of the database file; `:memory:` for one in memory. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  file!: string;
  /** `COLUMNAR_DUCKDB_IS_READ_ONLY`: opens the file for reading only. */
  @Field('boolean | undefined')
  @Sealed()
  isReadOnly: boolean | undefined;
  /**
   * `COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS`: how long a statement may run; 5 minutes when missing, no
   * limit with `0`.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /**
   * `COLUMNAR_DUCKDB_EAGER`: the connection opens at start; when missing, on for a database in
   * memory (`:memory:`), else off (it opens on its first call). `COLUMNAR_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
