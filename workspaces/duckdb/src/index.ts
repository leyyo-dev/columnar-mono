import './guard.ts';

export { ColumnarDuckdb, ColumnarDuckdbSetup, type ColumnarDuckdbNative } from './duckdb.ts';
export {
  COLUMNAR_DUCKDB_CONFIG,
  ColumnarDuckdbConfig,
  type ColumnarDuckdbOptions,
} from './config/duckdb.config.ts';
// The only DuckDB library of the process; applications import it from here.
export * as duckdb from '@duckdb/node-api';
