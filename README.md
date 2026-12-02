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

| Workspace  | Folder                  | Package                      | What it is                                                            |
| ---------- | ----------------------- | ---------------------------- | --------------------------------------------------------------------- |
| base       | `workspaces/base`       | `@leyyo/columnar`            | the columnar base                                                     |
| testing    | `workspaces/testing`    | `@leyyo/columnar-testing`    | the shared driver tests, on Vitest; a dev dependency of tests only    |
| duckdb     | `workspaces/duckdb`     | `@leyyo/columnar-duckdb`     | the DuckDB driver, in process, on @duckdb/node-api                    |
| clickhouse | `workspaces/clickhouse` | `@leyyo/columnar-clickhouse` | the ClickHouse driver, on @clickhouse/client                          |
| bigquery   | `workspaces/bigquery`   | `@leyyo/columnar-bigquery`   | the BigQuery driver, on @google-cloud/bigquery                        |
| snowflake  | `workspaces/snowflake`  | `@leyyo/columnar-snowflake`  | the Snowflake driver, on snowflake-sdk                                |
| redshift   | `workspaces/redshift`   | `@leyyo/columnar-redshift`   | the Redshift driver: pg (through @leyyo/sql-postgres) or the Data API |
| databricks | `workspaces/databricks` | `@leyyo/columnar-databricks` | the Databricks SQL driver, on @databricks/sql                         |
| druid      | `workspaces/druid`      | `@leyyo/columnar-druid`      | the Druid driver, over its SQL API through @leyyo/http                |
| pinot      | `workspaces/pinot`      | `@leyyo/columnar-pinot`      | the Pinot driver, over its broker's SQL API through @leyyo/http       |
| migrate    | `workspaces/migrate`    | `@leyyo/columnar-migrate`    | migrations and seeds on @leyyo/migrate: SQL files, @leyyo/lock        |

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
