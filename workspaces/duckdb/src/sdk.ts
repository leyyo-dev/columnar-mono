/**
 * The DuckDB library the connections use, for applications that need it (its value types, the
 * configuration of `.native(...)`): `import { duckdb } from '@leyyo/columnar-duckdb/sdk'`. Kept out
 * of the main entry, so importing the driver loads no library; the driver loads it when a
 * connection opens.
 */
export * as duckdb from '@duckdb/node-api';
