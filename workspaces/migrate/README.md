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

               ░██                            ░██
                                              ░██
░█████████████ ░██ ░████████░██░████░██████░████████░███████
░██   ░██   ░██░██░██    ░██░███         ░██  ░██  ░██    ░██
░██   ░██   ░██░██░██    ░██░██     ░███████  ░██  ░█████████
░██   ░██   ░██░██░██   ░███░██    ░██   ░██  ░██  ░██
░██   ░██   ░██░██ ░█████░██░██     ░█████░██  ░████░███████
                         ░██
                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 analytics
🟩 database
🟩 migration
🟩 seed
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/columnar-migrate

Versioned schema changes (migrations) and starting data (seeds) of the columnar connections of
`@leyyo/columnar` (DuckDB, ClickHouse, BigQuery, Snowflake, Redshift, Databricks), on the shared
engine of `@leyyo/migrate`: forward only, each step once, recorded in the database itself.

## Steps

Steps in code run on every database with records; files are SQL in the database's own dialect.

| Database                                                      | Files                                              |
| ------------------------------------------------------------- | -------------------------------------------------- |
| DuckDB, ClickHouse, BigQuery, Snowflake, Redshift, Databricks | `migrations/clickhouse/main/V001__daily-sales.sql` |
| Seeds of an environment                                       | `seeds/clickhouse/main/test/S001__demo-day.sql`    |

```ts
import { columnarMigrations } from '@leyyo/columnar-migrate';

columnarMigrations.define({
  connection: 'main',
  version: 2,
  name: 'sales-by-region',
  up: async (db) => {
    await db.execute(
      'CREATE MATERIALIZED VIEW IF NOT EXISTS sales_by_region ENGINE = SummingMergeTree ORDER BY region AS SELECT region, sum(total) AS total FROM daily_sales GROUP BY region',
    );
  },
});
```

- **Tables, views and projections.** A step makes what the database has: `CREATE TABLE`,
  `ALTER TABLE ... ADD COLUMN`, materialized views, ClickHouse projections and skipping indexes,
  BigQuery partitioning and clustering, Snowflake clustering keys, Delta table properties.
- **Statements.** A file is cut at the `;` that ends each statement, outside quotes, comments and
  `$$` bodies (`sqlSplitter` of `@leyyo/migrate`); on ClickHouse, BigQuery and Databricks a quote
  after a backslash belongs to the string. Every file has a SHA-256 checksum: a file changed after
  it ran stops the run.
- **History.** A record of `@leyyo/columnar` (`getRecord`, `setRecordIf`), `leyyo-migrate:history`
  with a field per step, written atomically in each database's own way (see the README of each
  driver).
- **Lock.** `migrateLock` of `@leyyo/migrate`: the lock `migrate:<tech>/<name>` in the lock store
  the application attaches, `LockRecords.create().configure({ store: 'main' }).attach()` of
  `@leyyo/lock-records` or `LockCache.create().configure({ cache: 'main' }).attach()` of `@leyyo/lock-cache` on Redis
  (2026-12-02; a lease record of the database before, judged by the clocks of the pods). It is
  judged by the clock of the lock store and fenced. A run without a lock store stops with a
  developer error that names what to attach. Another pod waits up to 5 minutes
  (`MigrateLockTimeoutError`); the lock of a pod that died is taken once its lease ends.
  A history whose compare-and-set fails (another runner wrote it since this one read it: the
  lock no longer guards the run) stops the run with `MigrateLeaseLostError` (2026-11-26); the
  step it just ran stays unrecorded and runs again on the next run, so steps are written to
  run again. Before, the failed write was ignored and the next steps ran as if it was recorded.
- **Druid and Pinot.** They have no DML or DDL over their query API, so they hold no records: their
  migrations fail with `leyyo.columnar.no-compare-and-set`. Their tables come from their own
  ingestion specs and table configs, deployed with the application.
- **No transaction across a step.** A failing step may leave part of its work done (and not
  recorded): write steps that may run again (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`).

## Running

| How                             | What                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `leyyo run columnar.migrate`    | the migrations of every attached connection (`leyyo migrate columnar`)               |
| `leyyo run columnar.seed`       | the seeds of `DEPLOY_ENV`                                                            |
| `... --clickhouse`              | only the ClickHouse connection `main`; `--<tech> [name]` may repeat                  |
| `COLUMNAR_MIGRATE_ON_START`     | migrations at start (`leyyo start --migrate`), off by default                        |
| `COLUMNAR_SEED_ON_START`        | seeds at start (`leyyo start --seed`), off by default                                |
| `COLUMNAR_MIGRATE_SHOULD_CHECK` | with `COLUMNAR_MIGRATE_ON_START` off, a check of the history at start, on by default |
| `columnarMigrate.migrate()`     | the same from code; `.seed(...)`                                                     |

At start, the migrations run at bootstrap right after `ColumnarHost` has checked the config of the
connections and opened the eager ones, and the seeds at the end of bootstrap, after the
migrations; both before anything serves. They open only the connections they have steps for: a
connection left for its first call (`@leyyo/columnar`, "When a connection opens") that has no
migration or seed stays closed and opens on its first call later. A required connection that
cannot open for its steps stops the start. A process started for a task (`leyyo run`) skips the
settings at start; a task opens a connection on its first statement on it.

A connection attached after the migrations of the start ran gets its steps in the same start: one
attached inside a bootstrap hook is migrated (or checked) and seeded at the end of bootstrap, before
the ready stage; one attached inside a ready hook at `verify`, before the application counts as
running; its migrations always before its seeds, and a failing step stops the start (columnar-t268).

An optional connection (`.optional()`) that is down at start stops nothing: the other connections
get their steps, a warning is logged, and its own run when it is back, the migrations before the
seeds, retried until they succeed (columnar-t270). A required one that is down stops the start
(columnar-t271).

A connection attached while the application runs gets nothing by itself, since no start is left to
fail, and a developer warning says so once per connection: `leyyo.columnar.migrate.late.source`,
with `skipped` (`migrations`, `seeds`), a `hint` and a `fix`; nothing is opened or run for it. Call
`await columnarMigrate.migrate(['--<tech>', name])` (and `columnarMigrate.seed(...)`) after the
attach (columnar-t269).

Where the migrations do not run at start (`COLUMNAR_MIGRATE_ON_START` off, and not a task),
`ColumnarMigrateHost` checks them instead (`COLUMNAR_MIGRATE_SHOULD_CHECK`, on by default;
`columnarMigrate.check()` from code): it reads the history of every connection that has migrations without
the lock, its record, and logs the warning `The history has steps the code does not` (with `versions`
and the code's `latest`) when the history holds a step the code lacks, so a pod of an older image
says its schema is ahead of it (columnar-t256 on DuckDB, columnar-t156 on ClickHouse). It never creates the history: a missing one reads as
empty. A history that cannot be read is logged at `debug`. The check opens such a connection at
start, as the migrations would; turn it off where a connection must stay closed until its first call.

## Testing

DuckDB in memory (`@leyyo/columnar-duckdb`, `file: ':memory:'`) runs the migrations of a test
with no server: the history is a record there too. The lock takes the memory store of
`@leyyo/lock`: `locks.attachMemory()`, and `locks.$testReset()` after each test.
