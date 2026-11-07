import './guard.ts';

export { ClickhouseDatabase, ClickhouseSetup, type ClickhouseSetupOptions } from './clickhouse.ts';
// The only ClickHouse client of the process; applications import it from here.
export * as clickhouse from '@clickhouse/client';
