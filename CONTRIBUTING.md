# Contributing

Leyyo monorepo of columnar (analytical) databases (the leyyo `mon` rules). The base package
`@leyyo/columnar` lives in `workspaces/base`; every driver is `@leyyo/columnar-{role}` in
`workspaces/{role}`. The root `workspaces` field lists them in build order. The design and its
decisions are in `docs/design.md`, the later phases in `docs/todo.md`; `workspaces.md` lists the
drivers planned. The developer tools (version, commit, publish, banner) come from the global leyyo
CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/columnar` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported from it (`duckdb`,
  `clickhouse`, `bigquery`, `snowflake`, `redshiftData`).
- A driver on a library another Leyyo package already installs builds on that package instead, as
  a peer dependency: `columnar-redshift` takes `pg` from `@leyyo/sql-postgres`; `columnar-druid`
  and `columnar-pinot` send HTTP through `@leyyo/http`.
- No package reads environment variables; the application passes the options.
- There is no `columnar-contracts` and no `columnar-types`.
- Inside this repository packages resolve to their source through the `@leyyo/columnar-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Columnar databases are not providers (`prv.6.1`): a driver extends `ColumnarDatabase`, its
  setup `ColumnarSetup`; `.attach()` adds the connection to the pool (`columnars.get(name)`,
  `@InjectColumnar`), and `ColumnarHost` opens and closes them with the lifecycle.
- A driver's own setup method (`.duckdb(...)`, `.clickhouse(...)`) is required; it passes its
  name to `ColumnarSetup`, which refuses a setup without it or with two of them.
- A driver implements `run` and `append` (the bulk path behind `insert`), and maps the errors of
  its library to the error classes of `@leyyo/columnar` in `errorClassOf`, by code where the
  library gives one.
- When the application has imported `@leyyo/app-infra`, `ColumnarHost` registers a non-critical
  health check per connection (`columnar-<name>`, running `ping()`, `SELECT 1`); the package never
  loads it itself. `@leyyo/app-infra` is an optional peer dependency of the base. The host also
  attaches `columnarMetrics` (`columnar_operations_total{connection, op, result}`,
  `columnar_operation_duration_seconds{connection, op}`), measured in the base for every driver;
  labels never hold SQL, values or ids (`nam.10.6`).
- A driver whose database loads rows only through its own ingestion (Druid, Pinot) sets
  `hasInsert` to `false`; the base refuses `insert`.
- Druid and Pinot call their HTTP APIs through `HttpClient` of `@leyyo/http`; the application
  attaches an http-client provider (`@leyyo/http-axios`). Their tests attach a fake one.
- A driver whose database takes no parameters sets `hasParams` to `false`; the base refuses them.
- Every package registers itself with `packageGuard` in `src/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, with hierarchical ids.
- Test runs are quiet: console output shows only for failing tests.
- The memory implementation of the base (`prv.6.8`) is DuckDB in memory
  (`@leyyo/columnar-duckdb`, `file: ':memory:'`), named in the base's README; there is no
  separate memory store.
- Every driver runs the shared suite of `@leyyo/columnar/testing` (`columnarSuite`). DuckDB runs
  it always, in memory; the others run it when their address is set and are skipped otherwise:
  | Variable                               | Value                                                                                                                                                   |
  | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `CLICKHOUSE_URL`                       | `http://user:password@host:8123/database`                                                                                                               |
  | `BIGQUERY_EMULATOR_URL`                | `http://localhost:9050`, the emulator with project `leyyo` and dataset `suite`                                                                          |
  | `BIGQUERY_PROJECT`, `BIGQUERY_DATASET` | BigQuery itself, with Application Default Credentials                                                                                                   |
  | `SNOWFLAKE_URL`                        | `snowflake://user:password@account/database/schema?warehouse=WH&role=ROLE`                                                                              |
  | `REDSHIFT_URL`                         | `postgres://user:password@host:5439/database`; a plain PostgreSQL works too                                                                             |
  | `DATABRICKS_URL`                       | `databricks://token:<token>@host/sql/1.0/warehouses/<id>?catalog=main&schema=default`                                                                   |
  | `DRUID_URL`, `PINOT_URL`               | the router of Druid, the broker of Pinot; no shared suite (no `CREATE TABLE`), a few statements on the server's tables                                  |
  | `REDSHIFT_DATA_DATABASE`               | with `REDSHIFT_DATA_WORKGROUP` or `REDSHIFT_DATA_CLUSTER`, and `REDSHIFT_DATA_SECRET_ARN` or `REDSHIFT_DATA_USER`; AWS credentials from the environment |
- A local run, in throwaway containers:
  `docker run -d --rm -p 18123:8123 -e CLICKHOUSE_USER=leyyo -e CLICKHOUSE_PASSWORD=leyyo -e CLICKHOUSE_DB=leyyo clickhouse/clickhouse-server:25.8-alpine`
  and
  `docker run -d --rm -p 19050:9050 ghcr.io/goccy/bigquery-emulator:latest --project=leyyo --dataset=suite`,
  then `CLICKHOUSE_URL=http://leyyo:leyyo@localhost:18123/leyyo BIGQUERY_EMULATOR_URL=http://localhost:19050 npm test`.

## Before committing

`npm run check` must pass. Every commit raises the version, the same in every workspace:
`leyyo commit "<message>"` raises the build number when needed. The pre-commit hook
(`leyyo guard`) refuses a commit whose version is not greater than the one in `HEAD`.
