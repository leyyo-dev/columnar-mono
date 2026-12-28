# Contributing

Leyyo monorepo of columnar (analytical) databases (the leyyo `mon` rules). The base package
`@leyyo/columnar` lives in `workspaces/base`; every driver is `@leyyo/columnar-{role}` in
`workspaces/{role}`. The root `workspaces` field lists them in build order. The design and its
decisions are in `docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono; `workspaces.md` lists the
drivers planned. The developer tools (version, commit, publish, banner) come from the global leyyo
CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/columnar` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only, loaded with `await import(...)` when
  a connection opens (types with `import type`), and re-exported only from its `/sdk` entry
  (`duckdb`, `clickhouse`, `bigquery`, `snowflake`, `databricks`, `redshiftData`), so importing a
  driver loads no library (`dsr.3.8`). An error of a library is mapped without loading it (by its
  class name, or once the open loaded it).
- A driver on a library another Leyyo package already installs builds on that package instead, as
  a peer dependency: `columnar-redshift` takes `pg` from `@leyyo/sql-postgres/sdk` (with
  `await import(...)` when a connection in the PostgreSQL mode opens); `columnar-druid`
  and `columnar-pinot` send HTTP through `@leyyo/http`.
- No package reads environment variables itself: a driver's config (`COLUMNAR_{DRIVER}_*`) is read
  only when an application configures a connection with it; the base's `ColumnarConfig`
  (`COLUMNAR_EAGER`) is read when a connection decides whether it is eager.
- There is no `columnar-contracts` and no `columnar-types`.
- Inside this repository packages resolve to their source through the `@leyyo/columnar-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Columnar databases are data sources (the leyyo `dsr` rule), not providers (`prv.6.1`): a
  driver `Columnar{Driver}` extends `ColumnarBase`, its setup `ColumnarSetup` (`.configure(...)`,
  `.native(...)`, `.attach()`); its config `Columnar{Driver}Config` (`COLUMNAR_{DRIVER}_*`) is on
  demand. `.attach()` adds the connection to the pool (`columnars.get(name)`, `main` by default,
  `@InjectColumnar`), and `ColumnarHost` reads every config at bootstrap and registers the
  connections with `connections` of `@leyyo/core`: a columnar database is `outbound`
  (`static direction`), so a connection opens on its first call (`openOnFirstUse` in the base), at
  bootstrap only when eager (`eager`, `COLUMNAR_{DRIVER}_EAGER`, `COLUMNAR_EAGER`, which wins;
  DuckDB in memory is eager by default through `eagerOf`). Tests that need an open at bootstrap
  (the contract suite) configure `eager: true`.
- A driver reads its options (`this.resolved()`, `this.queryTimeoutMs`) when it opens, never in
  its constructor: a config is read at bootstrap, after the load.
- The fields of a config class that say where and as whom a driver connects (URLs, hosts, files,
  projects, accounts, databases, schemas, credentials, modes) are `@Sealed()` (`dsr.9.1`): they
  never change while running; only timeouts and poll intervals stay open. Each driver's test lists
  its sealed fields.
- A driver implements `run` and `append` (the bulk path behind `insert`), and maps the errors of
  its library to the error classes of `@leyyo/columnar` in `errorClassOf`, by code where the
  library gives one.
- The base gives drivers `isNetworkCode(code)` (the socket codes of Node.js) and
  `warnOverridden(library, keys, path?)` (the fields of `.native(...)` the options win over), so
  drivers keep no copies of them. The tests of the HTTP drivers share the fake HTTP provider of
  `workspaces/druid/test/fake-provider.ts`.
- `ColumnarHost` registers a non-critical health check per connection (`columnar-<name>`, running
  `ping()`, `SELECT 1`) in `healthChecks` of `@leyyo/core`, and `columnarMetrics`
  (`columnar_operations_total{connection, op, result}`,
  `columnar_operation_duration_seconds{connection, op}`) creates its metrics through
  `metricFactory` of `@leyyo/core` at their first use, measured in the base for every driver;
  labels never hold SQL, values or ids (`nam.10.6`). The package never depends on
  `@leyyo/app-infra` (`inf.8.1`); it plugs into those contracts when the application imports it.
  Tests read them from the recorder of `testTool.infra()` (`infra: true` in the contract suite).
- A driver whose database loads rows only through its own ingestion (Druid, Pinot) sets
  `hasInsert` to `false`; the base refuses `insert`.
- Druid and Pinot call their HTTP APIs through `HttpClient` of `@leyyo/http`; the application
  attaches an http-client provider (`@leyyo/http-axios`). Their tests attach a fake one.
- A driver whose database takes no parameters sets `hasParams` to `false`; the base refuses them.
- The base sends the hooks of `columnars.hook(...)` (`docs/hooks.md` of leyyo/common-mono):
  `connect()` calls `sourceHookTool.opened` after a successful open and `close()` calls
  `sourceHookTool.closed`, with the settings and the `.native(...)` the base keeps; drivers only
  forward a connection's own hooks (below). The hook set is `columnarHooks` in `src/hooks.ts`, not exported;
  `columnars.$testReset()` forgets the hooks too.
- A connection's own hooks: `.hook(...)` of `ColumnarSetup` collects them into a `HookSet` made for the
  connection, which the factory gets as its fourth argument and the driver passes on to
  `ColumnarBase`'s constructor after the library (`undefined` without one), as it passes `.native(...)`.
  The base gives it as `own` to `sourceHookTool.opened` and `closed`; `columnars.hook(...)` takes
  `HookAddOptions` (`override`). A new driver forwards `hooks` the same way.
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[columnar-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Test runs are quiet: console output shows only for failing tests.
- The memory implementation of the base (`prv.6.8`) is DuckDB in memory
  (`@leyyo/columnar-duckdb`, `file: ':memory:'`), named in the base's README; there is no
  separate memory store.
- The contract of every data source area (pool, setup, host, attach guard, optional connections,
  closed and dropped connections, health checks, hooks, metrics) runs from `dataSourceContractSuite` of `@leyyo/test/vitest` in
  `workspaces/base/test/contract.test.ts`, through the fake database; the guard tests of every
  package are `guardSuite(...)`. Config sources, thrown errors, waits and the keys of a server
  suite come from `testTool` of `@leyyo/core/testing`.
- Every driver runs the shared suite of `@leyyo/columnar-testing` (`columnarSuite`). DuckDB runs
  it always, in memory; the others run it when their own keys are set (`dsr.7.1`) and are skipped
  otherwise. Their values are in the "Env" blocks of the leyyo catalog (`docker-compose/test-containers/README.md` of leyyo/docker-compose; start a container with `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile <name> up -d`):
  | Keys                                                                                                                           | Local container               |
  | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
  | `COLUMNAR_CLICKHOUSE_URL`, `_USER`, `_PASSWORD`, `_DATABASE`                                                                   | `ly-clickhouse`               |
  | `COLUMNAR_BIGQUERY_API_ENDPOINT`, `_PROJECT_ID`, `_DATASET`                                                                    | `ly-bigquery-emulator`        |
  | `COLUMNAR_BIGQUERY_PROJECT_ID`, `_DATASET` without an endpoint: BigQuery itself, with ADC                                      | none                          |
  | `COLUMNAR_REDSHIFT_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_PASSWORD` (cluster mode)                                            | `ly-postgres` (same protocol) |
  | `COLUMNAR_REDSHIFT_WORKGROUP_NAME` or `_CLUSTER_IDENTIFIER`, with `_DATABASE` (Data API); AWS credentials from the environment | none                          |
  | `COLUMNAR_SNOWFLAKE_ACCOUNT`, `_USER`, `_PASSWORD`, `_WAREHOUSE`, `_DATABASE`, `_SCHEMA`, `_ROLE`                              | none                          |
  | `COLUMNAR_DATABRICKS_HOST`, `_PATH`, `_TOKEN`, `_CATALOG`, `_SCHEMA`                                                           | none                          |
  | `COLUMNAR_PINOT_URL`; `COLUMNAR_DRUID_URL` (no shared suite: a few statements on the server's tables)                          | `ly-pinot`; Druid none        |
- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each package it changes and leaves the others as they are. Stage the files (`git add`), then `leyyo commit "<message>"` raises the build number of the changed packages when needed (`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook (`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the version of a package that did not change.
