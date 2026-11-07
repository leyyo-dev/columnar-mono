import './guard.ts';

export {
  DuckdbDatabase,
  DuckdbSetup,
  type DuckdbOptions,
  type DuckdbSetupOptions,
} from './duckdb.ts';
// The only DuckDB library of the process; applications import it from here.
export * as duckdb from '@duckdb/node-api';
