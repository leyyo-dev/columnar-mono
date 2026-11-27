/**
 * The ClickHouse client library the connections use, for applications that need it (the client
 * config of `.native(...)`, its settings and errors): `import { clickhouse } from
 * '@leyyo/columnar-clickhouse/sdk'`. Kept out of the main entry, so importing the driver loads no
 * library; the driver loads it when a connection opens.
 */
export * as clickhouse from '@clickhouse/client';
