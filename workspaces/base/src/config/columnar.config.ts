import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarConfig`. */
export const COLUMNAR_CONFIG = FQN.of('ColumnarConfig');

/**
 * The settings of every columnar connection of the process, `COLUMNAR_*`: operations force an
 * open without code. It wins over the same key of a connection's own config
 * (`COLUMNAR_CLICKHOUSE_EAGER`) and over its `.configure(...)`.
 */
@Config(COLUMNAR_CONFIG, { prefix: 'COLUMNAR' })
export class ColumnarConfig {
  /**
   * `COLUMNAR_EAGER`: every columnar connection opens at start (`true`) or on its first call
   * (`false`); when unset each connection's own `eager` decides (off by default, on for DuckDB in
   * memory).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
