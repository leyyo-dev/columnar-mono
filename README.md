<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                    ░██
                    ░██
 ░███████  ░███████ ░██░██    ░██░█████████████ ░████████  ░██████  ░██░████
░██    ░██░██    ░██░██░██    ░██░██   ░██   ░██░██    ░██      ░██ ░███
░██       ░██    ░██░██░██    ░██░██   ░██   ░██░██    ░██ ░███████ ░██
░██    ░██░██    ░██░██░██   ░███░██   ░██   ░██░██    ░██░██   ░██ ░██
 ░███████  ░███████ ░██ ░█████░██░██   ░██   ░██░██    ░██ ░█████░██░██

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

_Adapters for connecting to column-oriented databases._

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/columnar-mono

Columnar (analytical) databases of the Leyyo platform for Node.js: the columnar base and its
drivers. A connection is named, set up the same way for every database, opens on its first call
(at bootstrap when eager) and closes at shutdown, and is injected into services. A driver loads
its library only when a connection opens and re-exports it from its `/sdk` entry only. It runs statements with `execute` and loads
rows in bulk with `insert`; everything else goes through the library's own client (`native`).
Errors of every library come out as the same error classes. Each workspace versions on its own.

| Workspace                                                                                | Package                                                                                  | What it is                                                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [base](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/base)             | [`@leyyo/columnar`](https://www.npmjs.com/package/@leyyo/columnar)                       | the columnar base                                                     |
| [testing](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/testing)       | [`@leyyo/columnar-testing`](https://www.npmjs.com/package/@leyyo/columnar-testing)       | the shared driver tests, on Vitest; a dev dependency of tests only    |
| [duckdb](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/duckdb)         | [`@leyyo/columnar-duckdb`](https://www.npmjs.com/package/@leyyo/columnar-duckdb)         | the DuckDB driver, in process, on @duckdb/node-api                    |
| [clickhouse](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/clickhouse) | [`@leyyo/columnar-clickhouse`](https://www.npmjs.com/package/@leyyo/columnar-clickhouse) | the ClickHouse driver, on @clickhouse/client                          |
| [bigquery](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/bigquery)     | [`@leyyo/columnar-bigquery`](https://www.npmjs.com/package/@leyyo/columnar-bigquery)     | the BigQuery driver, on @google-cloud/bigquery                        |
| [snowflake](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/snowflake)   | [`@leyyo/columnar-snowflake`](https://www.npmjs.com/package/@leyyo/columnar-snowflake)   | the Snowflake driver, on snowflake-sdk                                |
| [redshift](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/redshift)     | [`@leyyo/columnar-redshift`](https://www.npmjs.com/package/@leyyo/columnar-redshift)     | the Redshift driver: pg (through @leyyo/sql-postgres) or the Data API |
| [databricks](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/databricks) | [`@leyyo/columnar-databricks`](https://www.npmjs.com/package/@leyyo/columnar-databricks) | the Databricks SQL driver, on @databricks/sql                         |
| [druid](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/druid)           | [`@leyyo/columnar-druid`](https://www.npmjs.com/package/@leyyo/columnar-druid)           | the Druid driver, over its SQL API through @leyyo/http                |
| [pinot](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/pinot)           | [`@leyyo/columnar-pinot`](https://www.npmjs.com/package/@leyyo/columnar-pinot)           | the Pinot driver, over its broker's SQL API through @leyyo/http       |
| [migrate](https://github.com/leyyo-dev/columnar-mono/tree/main/workspaces/migrate)       | [`@leyyo/columnar-migrate`](https://www.npmjs.com/package/@leyyo/columnar-migrate)       | migrations and seeds on @leyyo/migrate: SQL files, @leyyo/lock        |

The drivers planned are in `workspaces.md`, the design in `docs/design.md`.

## Commands

| Command                    | What it does                                                           |
| -------------------------- | ---------------------------------------------------------------------- |
| `npm run check`            | typecheck, lint, format check, knip and the tests                      |
| `npm run build`            | builds every workspace into its `dist/`                                |
| `npm test`                 | runs the tests; a server's suite runs only when its URL is set         |
| `npm run test:dist`        | runs the tests against the built `dist/` output                        |
| `npm run fix`              | formats and fixes lint problems                                        |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks |
