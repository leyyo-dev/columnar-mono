# leyyo/columnar-mono design

Status: agreed, 2026-11-07; all three phases written the same day. No open questions; the
decisions are in section 11.

## 1. Goal and scope

Named connections to columnar (analytical) databases, set up the same way for every database and
handed to the application through DI. It is the analytical sibling of leyyo/sql-mono and follows
its shape; it is a thin layer, not a data access library:

- one setup chain per database, with the same Leyyo options for all of them,
- named connections, opened on their first call (at bootstrap when eager, see "When a connection
  opens") and closed at shutdown,
- one `execute` for statements, one `insert` for bulk loads, the driver's own client (`native`)
  for everything else,
- one set of error classes, mapped from every driver's errors.

Out of scope, for good or for now:

- **Environment variables.** The application reads its config and passes the values; no package
  reads `process.env`.
- **Query builders, ORMs.** Migrations came later (2026-11-20) as a package of their own,
  `@leyyo/columnar-migrate` on `@leyyo/migrate`, over the records of the base (`getRecord`,
  `setRecordIf`).
- **Streams, async jobs as objects, result pages, cost reports.** The application uses `native`
  (see `todo.md`).

Metrics and health checks came later: `columnar_operations_total` and
`columnar_operation_duration_seconds` (decision 21), and a health check per connection,
`columnar-<name>`, through `healthChecks` of `@leyyo/core` (`ping`). There is still no ping loop.

Relational databases are in leyyo/sql-mono, wide-column stores (Cassandra, Bigtable, HBase,
Azure Table Storage) in leyyo/widecolumn-mono, document stores (DynamoDB, ...) in
leyyo/document-mono.

## 2. Not providers

Databases are not providers (`prv.6.1`): there may be several of a kind and each owns
connections. columnar-mono has the shape of sql-mono:

| sql-mono     | columnar-mono     | Role                                                                       |
| ------------ | ----------------- | -------------------------------------------------------------------------- |
| `SqlBase`    | `ColumnarBase`    | abstract base of a connection; drivers extend it                           |
| `SqlSetup`   | `ColumnarSetup`   | the setup chain, ending with `.attach()`                                   |
| `sqls`       | `columnars`       | the pool of attached connections, by name (`prv.6.4`)                      |
| `SqlHost`    | `ColumnarHost`    | joins the lifecycle: opens the eager ones at bootstrap, closes at shutdown |
| `@InjectSql` | `@InjectColumnar` | lazy accessor over the pool                                                |

Why not on top of `@leyyo/sql`: a columnar database has no constraints, deadlocks or raised
errors, often no affected-row count, but quotas, slot limits and bulk inserts. Its error classes
and its methods differ, so it gets a base of its own (decided 2026-11-07).

## 3. Packages

| Folder                  | Package                      | Library                                                                   | Runs                    |
| ----------------------- | ---------------------------- | ------------------------------------------------------------------------- | ----------------------- |
| `workspaces/base`       | `@leyyo/columnar`            | none                                                                      |                         |
| `workspaces/duckdb`     | `@leyyo/columnar-duckdb`     | `@duckdb/node-api`                                                        | in process, file/memory |
| `workspaces/clickhouse` | `@leyyo/columnar-clickhouse` | `@clickhouse/client`                                                      | server, HTTP            |
| `workspaces/bigquery`   | `@leyyo/columnar-bigquery`   | `@google-cloud/bigquery`                                                  | cloud, jobs             |
| `workspaces/snowflake`  | `@leyyo/columnar-snowflake`  | `snowflake-sdk`                                                           | cloud                   |
| `workspaces/redshift`   | `@leyyo/columnar-redshift`   | `pg` (from `@leyyo/sql-postgres/sdk`) and `@aws-sdk/client-redshift-data` | cluster or Data API     |
| `workspaces/databricks` | `@leyyo/columnar-databricks` | `@databricks/sql`                                                         | cloud, SQL warehouse    |
| `workspaces/druid`      | `@leyyo/columnar-druid`      | none: Druid's SQL API over HTTP                                           | server, HTTP            |
| `workspaces/pinot`      | `@leyyo/columnar-pinot`      | none: Pinot broker's SQL API over HTTP                                    | server, HTTP            |

- All `x-be-component`, `x-mr-child`. No `columnar-types` and no `columnar-contracts`: nothing
  is shared with front ends.
- `@leyyo/core` and `@leyyo/columnar` are peer dependencies of every driver.
- A driver is the only package that installs its library, and re-exports it from its `/sdk` entry
  (`prv.3.2`; `clickhouse` from `@leyyo/columnar-clickhouse/sdk`), never from its main entry, so
  the application never adds the library to its own package.json and importing the driver loads no
  library.
- `@leyyo/columnar` never imports a driver or a library.
- Inside the repository packages resolve to their source through the `@leyyo/columnar-mono`
  condition, in builds to `dist/`.

## 4. Setup

```ts
ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach(); // COLUMNAR_CLICKHOUSE_*
const events = ColumnarClickhouse.create('events')
  .configure({ url, user, password, database: 'events', queryTimeoutMs: 30_000 })
  .native({ compression: { request: true } }) // @clickhouse/client's own options; optional
  .attach();

const dwh = ColumnarBigquery.create('dwh').configure({ projectId, location: 'EU' }).attach();

const local = ColumnarDuckdb.create('scratch').configure({ file: ':memory:' }).attach();

const rs = ColumnarRedshift.create('rs').configure({ host, database, user, password }).attach();
const rsData = ColumnarRedshift.create('rs-data')
  .configure({ mode: 'data-api', workgroupName, database, region })
  .attach();
```

Every driver follows the leyyo `dsr` rule (since 2026-11-08):

- `create(name?)`: kebab-case, unique among all columnar connections of the process; `main`
  without a name. A connection of another name reads `COLUMNAR_{DRIVER}_{NAME}_*` from the config.
- `.configure(...)` (required) takes the options, or the config's token, class or an arrow
  returning it, read at bootstrap after the config is loaded. Unlike sql-mono there is no common
  server shape: a URL, a project, an account and a warehouse have nothing in common, so each
  driver has its own options and config (`Columnar{Driver}Options`, `COLUMNAR_{DRIVER}_*`).
- `.native(...)` (optional) takes the library's own options; the options win over it, with a
  warning. Druid and Pinot have none; what only code gives (`tokenProvider`, `basicAuth`,
  `headers`, Druid's `context`, Pinot's `queryOptions`, Databricks' `configuration`) is in their
  options, and their configs are `Columnar{Driver}Conf`.
- Redshift has two modes in one config, `mode` (`ColumnarRedshiftMode`): `cluster` (the default)
  over the PostgreSQL protocol, `data-api` over the Redshift Data API. Its native is
  `{ pool?, dataApi? }`.
- `.attach()`: creates the connection, adds it to the pool and returns it. Nothing connects, and
  no config is read, before bootstrap; then `ColumnarHost` reads the config of every connection
  and opens the eager ones, and any other opens on its first call (see "When a connection
  opens").

## 5. Common options

```ts
interface ColumnarOptions {
  queryTimeoutMs?: number; // per statement, the driver's way: DuckDB interrupts, ClickHouse sets request_timeout and max_execution_time
  maxResponseBytes?: number; // the most bytes of an HTTP answer Druid and Pinot read whole
  cancelTimeoutMs?: number; // how long the cancel of a statement the client gave up on may take
}
```

The defaults are `COLUMNAR_LIMIT_DEFAULTS` (`dsr.10.3`): ceilings that only stop waiting or reading
without end; `0` turns each off.

- `queryTimeoutMs`: 5 minutes for Snowflake, Databricks, BigQuery, ClickHouse and DuckDB, whose
  database or library has no bound of its own (Snowflake's server allows 2 days; DuckDB runs every
  call of a connection in one queue, so one statement without a limit would block it for good).
  Drivers read it through `queryLimitMs` of the base. ClickHouse keeps a `request_timeout` or
  `max_execution_time` of `.native(...)` when the options give none. Druid and Pinot keep the
  server's own when it is missing (and a 5-minute limit of the whole HTTP call); Redshift has its
  own defaults (5 minutes per statement). Each call of its Data API has 30 s to answer; one without an
  answer is sent again, `ExecuteStatement` with the same `ClientToken` (2026-12-25).
- `maxResponseBytes`: 64 MiB; `readJson` (Druid, Pinot) stops reading a larger answer and fails
  with `ColumnarQueryError`.
- `cancelTimeoutMs`: 5 s (2026-11-16). A client-side timeout also stops the work on the server.
  Where the limit is the server's own, sent with the statement, the server stops it itself:
  Snowflake (`STATEMENT_TIMEOUT_IN_SECONDS`), Databricks (`STATEMENT_TIMEOUT` and `queryTimeout`;
  the operation is closed in any case, which cancels it), BigQuery (`jobTimeoutMs`), Redshift in a
  cluster (`statement_timeout`); DuckDB runs in the process and `interrupt()` stops the engine.
  Where the client gives up first, the driver cancels the statement without the caller waiting,
  within `cancelTimeoutMs`, and logs a cancel that fails as a warning (`warnNotStopped` of the
  base): ClickHouse sends every statement with a `query_id` and runs `KILL QUERY ... ASYNC` on the
  client's timeout (closing the HTTP request stops neither a write nor, by default, a read), Druid
  sends a `sqlQueryId` and cancels with `DELETE /druid/v2/sql/{id}`, Redshift's Data API with
  `CancelStatement`. Druid's and Pinot's server-side limit is never longer than the client's
  `timeoutMs`; Pinot cancels nothing (its cancel API needs a broker setting that is off by
  default).

`ColumnarHost` closes every connection at shutdown; one that fails to close is logged as a warning
with its name, and the others still close. One that has not closed within
`COLUMNAR_CLOSE_TIMEOUT_MS` (8 s, below the 10 s core gives a shutdown hook) is named once in a
warning and goes on closing in the background (2026-11-16).

Every driver's options extend it, and every config has `COLUMNAR_{DRIVER}_QUERY_TIMEOUT_MS`. BigQuery passes it as `jobTimeoutMs`, Snowflake as `STATEMENT_TIMEOUT_IN_SECONDS` of
every statement, Redshift as pg's `statement_timeout` or by cancelling a Data API statement.
Query labels (BigQuery labels, Snowflake query tags, ClickHouse `log_comment`) are in `todo.md`.

## 6. DI and the pool

```ts
columnars.get(); // `main`; DeveloperError when missing
columnars.get('events');
columnars.get(ColumnarClickhouse, 'events'); // typed `native`
columnars.find('events');
columnars.list();

@Injectable()
class ReportService {
  @InjectColumnar('events')
  accessor events!: ColumnarBase;
  @InjectColumnar(ColumnarBigquery, 'dwh')
  accessor dwh!: ColumnarBigquery;
}
```

- `ColumnarHost` is `@Injectable` and joins the application when `@leyyo/columnar` is imported:
  it reads the config of every connection at bootstrap, opens the eager ones then (a required one
  that fails stops the start), leaves the others for their first call (see "When a connection
  opens") and closes them at shutdown.
- Every connection gets a non-critical health check in `healthChecks` of `@leyyo/core`,
  `columnar-<name>`, which runs `ping()` (`SELECT 1`) once the application plugs a health package
  into the core (`@leyyo/app-infra` does it when imported). On BigQuery that is a query job per
  check. A connection that has not opened yet is `UP` (`connection: idle`) without a ping, and the
  check never opens it.

## 7. The connection

```ts
abstract class ColumnarBase<N, O extends ColumnarOptions, C = O> {
  readonly name: string;
  readonly tech: string; // 'clickhouse', 'duckdb', ...
  readonly native: N; // DuckDBConnection, ClickHouseClient, ...
  readonly hasParams: boolean; // false where the database takes no parameters (Pinot)
  execute<R = Record<string, unknown>>(
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>>;
  insert(table: string, rows: readonly ColumnarRow[]): Promise<void>; // ColumnarRow: Record<string, unknown>
  mapError(e: unknown, op?: string): BaseError;
}

interface ColumnarResult<R> {
  rows: R[]; // empty for statements that return none
  affected?: number; // only where the system tells it (BigQuery, Snowflake, Databricks DML)
}
```

- **Parameters are written as the database writes them**, as in sql-mono: `{name:Type}` for
  ClickHouse, `@name` or `?` for BigQuery, `?` or `:1` for Snowflake, `$1` or `?` for DuckDB,
  `$1` for Redshift, `:name` for Redshift's Data API and Databricks, `?` for Druid. No rewriting.
- Pinot's SQL API has no parameters: a call with parameters is refused (`hasParams` is `false`,
  `leyyo.columnar.no-params`), like `hasPatterns` in pubsub-mono.
- ClickHouse runs a statement that starts with `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXISTS` or
  `EXPLAIN` (after comments) as a query in `JSONEachRow`, anything else as a command. 64-bit
  integers come back as strings by default (`output_format_json_quote_64bit_integers`), so no
  digit is lost.
- `insert` takes a table name of one to three dotted parts, each `[A-Za-z_][A-Za-z0-9_$]*`
  (`leyyo.columnar.invalid-table` otherwise, checked in the base; BigQuery widens it with
  `tableNamePattern`, as it never puts the name into a statement). Drivers quote each part in
  their dialect, folded as the database folds unquoted names, so the name is never part of the
  statement's text.
- `insert` is the bulk path every analytical database has and wants: ClickHouse's `insert` with
  `JSONEachRow`, DuckDB's appender, BigQuery's `insertAll` / Storage Write, Snowflake's and
  Databricks' multi-row `INSERT`, Druid's `INSERT ... SELECT` from inline data. Rows are plain
  objects keyed by column name.
- Long-running queries (BigQuery jobs, Snowflake async, Redshift Data API statements) are awaited
  inside `execute`; `queryTimeoutMs` bounds the wait and cancels the job. The Data API is polled
  until a deadline also without it (5 minutes, 30 seconds for the check of `connect`).
- Rows come back as the library gives them; only the envelope is the same, and 64-bit and wider
  integers are strings in every driver (ClickHouse quotes them, BigQuery casts INT64 with
  `wrapIntegers`, DuckDB turns its `bigint`s into text, Snowflake reads integers as exact big
  integers with `jsTreatIntegerAsBigInt`, Databricks with `preserveBigNumericPrecision` (2026-11-16; Arrow answers only, `DECIMAL` kept as a number), Druid, Pinot and the Data API of Redshift parse their
  JSON without losing a digit; decision 25), so a result is plain JSON. `insert` takes
  the rows keyed by column name; a missing column gets its default, and DuckDB, whose appender
  takes values by position, refuses a key that is no column (`ColumnarQueryError`).
- DuckDB keeps one connection: its statements (and `insert`) run one after another, so the time of
  `queryTimeoutMs` starts when a statement runs and the connection's `interrupt()` stops only that
  one; transactions, temporary tables, `SET` and `USE` stay on the connection (2026-11-15; before,
  each timed statement had a connection of its own and lost them). An interrupt inside a
  transaction aborts it; the caller rolls back.
- Defaults that only stop waiting forever (2026-11-15), each with its option and `0` to turn it
  off: Redshift's cluster pool waits 10 s for a connection (`connectTimeoutMs`), lets a statement
  run 5 minutes (`queryTimeoutMs`, pg's `statement_timeout`) and keeps TCP keepalive on (pg's
  `keepAlive`, `.native({ pool })` turns it off); a call of Druid or Pinot, its streamed answer
  too, ends after 5 minutes (`timeoutMs`).
- `connect` keeps its open in flight: a second `connect` shares it, and `close` waits for it and
  closes the client it gives, so an open that ends after a close leaves nothing behind.
- A driver with a long-lived session (Snowflake, Databricks) tells a lost one apart
  (`isSessionLost`); the base then opens a new client once for every call that saw it lost and
  runs the statement again when it only reads (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, but not a
  `SELECT ... INTO`, which creates a table; a `CREATE TABLE ... AS SELECT` or a `WITH ...` never
  counts as a read); a write or an insert fails, and the next call uses the new client. Snowflake also keeps its session
  alive with a heartbeat (`clientSessionKeepAlive`, which `.native(...)` may turn off).
- Everything else (streams, result pages, job objects, `COPY`/stage loads) goes through `native`;
  its errors are the library's, `mapError` maps them.

## 8. Errors

One class per kind (`err.1.2`), in `@leyyo/columnar`, extending the base classes of
`@leyyo/core`. No class carries a code (`err.1.1`).

| Class                         | Extends                   | When                                                                                                              |
| ----------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ColumnarUnavailableError`    | `ServiceUnavailableError` | the server or the API cannot be reached, the connection broke; the only class that marks a connection down        |
| `ColumnarTimeoutError`        | `GatewayTimeoutError`     | one statement did not finish in time, or was cancelled for it                                                     |
| `ColumnarAuthenticationError` | `BaseError`               | the credentials were refused or have no right to the project, warehouse or database (500, a problem of the setup) |
| `ColumnarQuotaError`          | `TooManyRequestsError`    | a rate limit, a quota, a concurrency or slot limit, a memory or bytes-scanned limit (429, decision 24)            |
| `ColumnarQueryError`          | `BaseError`               | the statement is wrong: syntax, unknown table or column, wrong types                                              |
| `ColumnarDatabaseError`       | `BaseError`               | any other failure of the database or its library                                                                  |

- Params: `connection` (the connection name), `driver` (its `tech`) and `op` (`execute`, `insert`, `connect`, `close` or
  what the caller gives `mapError`). Never the values of the parameters or rows.
- Mistakes in the setup are `DeveloperError`s with `leyyo.columnar.*` keys.
- Texts in `src/assets/i18n/en.json` of the base (the leyyo `txt` rule).

## 9. Tests

- `@leyyo/columnar-testing` ships the shared suite (`columnarSuite`): setup checks, the pool,
  `execute`, `insert`, the error classes.
- DuckDB runs it always, in memory.
- Every driver's server tests read its own keys (`dsr.7.1`, listed in `CONTRIBUTING.md`) and are
  skipped without them. Local containers of the leyyo catalog: `ly-clickhouse`,
  `ly-bigquery-emulator`, `ly-pinot`, and `ly-postgres` for Redshift's cluster mode; Druid needs a
  compose setup of its own.
- Cloud only, run when their account is set: BigQuery (without an endpoint, Application Default
  Credentials), Snowflake, Redshift's Data API, Databricks. Their error mapping and statement
  building are tested without a server too (a fake connection of snowflake-sdk, a fake client of
  the Data API).
- Redshift's cluster mode also runs against a plain PostgreSQL, which speaks the same protocol.
- The BigQuery emulator differs from BigQuery: it ignores the default dataset of a job, gives
  `jobInternalError` for every wrong statement and tells no DML count. The suite takes `gaps`,
  tests a target skips with a reason, for such differences.
- The tables of a run carry a prefix of its own, so a shared account is fine.

## 10. Phases

1. `@leyyo/columnar`, `@leyyo/columnar-duckdb` and `@leyyo/columnar-clickhouse` together: an
   in-process database and a server over HTTP, so the base is shaped by two that differ
   (`prv.4.1`).
2. BigQuery, Snowflake and Redshift (both modes): the cloud warehouses, asynchronous jobs.
3. Databricks, Druid and Pinot.

## 11. Decisions

Taken on 2026-11-07:

1. **Own base.** `@leyyo/columnar`, not drivers on top of `@leyyo/sql` (section 2).
2. **Redshift.** Both the PostgreSQL protocol and the Data API, in one package.
3. **Drivers.** DuckDB, ClickHouse, BigQuery, Snowflake, Redshift, Databricks, Druid, Pinot.
4. **`pg` for Redshift.** `@leyyo/columnar-redshift` takes `pg` from `@leyyo/sql-postgres/sdk`
   (`@leyyo/sql-postgres` is a peer dependency), so the process keeps one copy of `pg`; it loads
   it when a connection in the PostgreSQL mode opens (a Data API connection never loads it), opens
   its own pool and never appears in `sqls`.
5. **HTTP for Druid and Pinot.** Through `@leyyo/http` (`prv.6.2`), a peer dependency.
6. **`insert` in the base.** Every driver implements it (section 7), except the two that load
   rows only through their own ingestion (decision 15).
7. **Druid and Pinot.** Two packages.
8. **`.configure(...)` is required** (since decision 22). A setup is built from the options or the
   driver's config given to `.configure(...)`; one attached without it is a developer error
   (`leyyo.columnar.missing-options`). The earlier `.columnar(...)` and the driver's own methods
   are gone.
9. **No constraint class.** A broken key (DuckDB) is a `ColumnarQueryError`.
10. **ClickHouse errors by code.** The client takes the type from the message, which is not always
    the name of the code (`SELEC` for a syntax error), so the driver maps the numeric codes.
11. **BigQuery.** Statements run as query jobs (`createQueryJob`, then `getQueryResults`, whose
    answer has `numDmlAffectedRows`); `insert` is the streaming `insertAll`, where a missing column
    is NULL. `.configure({ dataset })` of BigQuery is the default dataset of statements and of `insert`.
12. **Snowflake.** One connection of snowflake-sdk; parameters positional only. `insert` binds
    every row to one `INSERT`, which the SDK sends through a stage when there are many; a missing
    column binds NULL. The SDK's own log file is off (set once, when the first open loads the
    SDK).
13. **Redshift.** One class, `mode` `cluster` or `data-api`, `native` pg's pool or the Data API
    client. On a cluster parameters are `$1` (an array), on the Data API `:name` (an object, values
    sent as text, never null). `insert` writes multi-row `INSERT`s with `DEFAULT` for a missing
    column. A failed Data API statement has no code: it is mapped by its message.
14. **No `module` condition in tests.** It sends Node to the AWS SDK's builds for bundlers;
    `vitest.shared.ts` leaves it out.
15. **No `insert` on Druid and Pinot** (phase 3). Druid loads rows through ingestion tasks
    (`INSERT ... SELECT` runs as an asynchronous MSQ task) and Pinot's broker has no API for rows
    at all (real-time tables read Kafka, offline tables load files). They set `hasInsert` to
    `false`, and the base refuses `insert` with `leyyo.columnar.no-insert`, as it refuses
    parameters with `hasParams`.
16. **Druid and Pinot have no shared suite.** Their SQL has no `CREATE TABLE`; their tests post
    through a fake http-client provider, and a server test (`COLUMNAR_DRUID_URL`, `COLUMNAR_PINOT_URL`) runs a few
    statements against the tables a server already has.
17. **Druid and Pinot are third parties of `HttpClient`.** No correlation id, no baggage;
    credentials only from their own `tokenProvider` (Bearer) or `basicAuth` (Basic, from
    `@leyyo/http` 4.1.13), never both.
18. **Platform errors of the clients are mapped.** `mapError` passes an error of the package as it
    is, asks the driver next, and passes another platform error (a `DeveloperError`) as it is only
    when the driver does not map it; so the HTTP errors of `@leyyo/http` become the classes of
    section 8. An error status the driver does not know is a `ColumnarDatabaseError`.
19. **Databricks.** One session of `@databricks/sql` per connection, its logger silent.
    Parameters `:name` (an object) or `?` (an array). A DML statement on a Delta table answers one
    row with `num_affected_rows`, which becomes `affected`. `insert` writes multi-row `INSERT`s
    with `DEFAULT` for a missing column. `queryTimeoutMs` sets the session's `STATEMENT_TIMEOUT`
    (SQL warehouses) and the statement's `queryTimeout` (clusters).
20. **Memory implementation: DuckDB in memory** (`prv.6.8`, 2026-11-07). The base ships no memory
    store of its own: a columnar store is queried with SQL, so a store of its own would need a SQL
    parser and would cover far less than an embedded engine. `@leyyo/columnar-duckdb` with
    `file: ':memory:'` stands in for it, named in the base's README, as SQLite `:memory:` does for
    leyyo/sql-mono; the shared suite runs against it always. Its SQL is DuckDB's: tests that need
    another dialect run against that system. A database in memory opens at bootstrap unless its
    `eager` says otherwise (see "When a connection opens").
21. **Metrics** (2026-11-07; through `metricFactory` of `@leyyo/core` since 2026-11-16, no longer
    through `@leyyo/app-infra`). `columnar_operations_total{connection,
op, result}` and `columnar_operation_duration_seconds{connection, op}`, measured in the base
    around `connect`, `execute`, `insert` and `ping`, so every driver has them; `ping` is its own
    `op`, so health checks do not count as statements. `result` is `ok` or `error`. The labels
    never hold the statement, its values or a table name (`nam.10.6`).
22. **The dsr rule** (2026-11-08). `ColumnarBase`, `Columnar{Driver}` with one `.configure(...)`,
    `.native(...)`, on-demand configs `COLUMNAR_{DRIVER}_*` and `main` as the default name. Redshift
    uses `pg` of `@leyyo/sql-postgres` but is not built on that driver (`dsr.5`): its config is its
    own, with no fallback to `SQL_POSTGRES_*` and no `PG*` aliases, and it never shares a
    connection of `SqlPostgres`. Its two modes are one config with `mode`.
23. **Hooks** (2026-11-08, `docs/hooks.md` of leyyo/common-mono). `columnars.hook(...)` takes a hook
    of the area (`opened`, `closed`) or a transport (`columnar.opened`, `columnar.closed`); the base
    sends `opened` after a successful `connect()` and `closed` from `close()`, through
    `sourceHookTool` of `@leyyo/core`, so every driver has them. Secrets of the driver's config go
    out as HMAC digests; nothing is built without a hook; a hook never fails the work.
24. **Throttling is a 429** (the user, 2026-11-15). A rate limit, a quota or another limit of a
    dependency is `ColumnarQuotaError`, a `TooManyRequestsError` (429), in every leyyo package;
    never a 504 and never a 503. A timeout stays `ColumnarTimeoutError` (504). Neither marks a
    connection down: only `ColumnarUnavailableError` (503) does, and only for a failure of the
    transport (a refused, dropped or unreachable connection; a failed DNS lookup, `EAI_AGAIN`
    too). Before, `ColumnarQuotaError` extended `GatewayTimeoutError` ("a 504 like a timeout"),
    and the ClickHouse client's `Timeout error.` (a statement over `queryTimeoutMs`) was
    `ColumnarUnavailableError`, so one slow statement took the connection down; it is
    `ColumnarTimeoutError` now.
25. **No integer loses a digit** (2026-11-15). Snowflake connects with `jsTreatIntegerAsBigInt`:
    an integer column (`NUMBER(p, 0)`; `INTEGER` and `BIGINT` are `NUMBER(38, 0)`) of more than 15
    digits comes as a string, a narrower one as a number. Druid and Pinot read their answer as a
    stream and parse it with `readJson` of the base (`JSON.parse` with the source text of each
    number, Node.js 22 and later): Druid asks for the types of the columns in a header row
    (`header`, `typesHeader`, `sqlTypesHeader`) and gives `BIGINT` columns as strings, Pinot its
    `LONG` and `LONG_ARRAY` columns by the `columnDataTypes` of the answer. The AWS client parses
    the answer of the Redshift Data API with a plain `JSON.parse`, so the driver adds a middleware
    in front of its parser that turns a `longValue` beyond 2^53 into a `stringValue` of its text;
    `int8` columns come as strings. Reading as a stream, the client's `timeoutMs` of Druid and
    Pinot runs only until the headers; a signal of the same `timeoutMs` bounds the whole call and
    ends as `ColumnarTimeoutError`.
26. **Snowflake's callbacks** (2026-11-15). snowflake-sdk calls a statement, a connect and a
    destroy that succeeded back with `null` as the error, not `undefined`; the driver treats only a
    present error as a failure. It connects with `connect(callback)`, not `connectAsync()`, which
    without a callback only logs a refused login and resolves.
27. **ClickHouse: the driver keeps the client's limit itself** (2026-12-23, columnar-257; taken by
    Claude). `request_timeout` of `@clickhouse/client` is a socket timeout: before the answer
    starts it fails with `Timeout error.`, but once the server has sent its headers (ClickHouse
    sends them with the first block of rows) the client only destroys the request, and reading the
    answer fails with Node's `aborted` (`ECONNRESET`), the same error as a server that went away.
    On ClickHouse 25.8 the first row of a slow select and a `request_timeout` of the same length
    race, so the same timeout was `ColumnarTimeoutError` or `ColumnarUnavailableError` (503, a
    mark-down, no `KILL QUERY`) by chance (`columnar-t93`). Every statement and insert now carries
    an `abort_signal` of the limit in effect (`queryTimeoutMs`, else `request_timeout` of
    `.native(...)`, else the client's 30 s; none when it is `0`): an error of the client, never one
    the server sent, after the signal fired is the client giving up, `ColumnarTimeoutError`, and
    the statement is killed. So the limit bounds the whole statement, reading its answer too; a
    connection that breaks before the limit stays `ColumnarUnavailableError`. Druid and Pinot
    already bound the whole call with a signal (decision 25); the other drivers send the limit to
    the server or stop the engine themselves.

## Range checks of the settings (2026-11-16)

Every time setting (`*Ms`) is a whole number of milliseconds from 0 (no limit) to 2147483647, the
longest timer of Node.js (a longer one, `Infinity` or `NaN` fires at once); an interval
(`*IntervalMs`, Redshift's `pollIntervalMs`) from 1, since 0 would poll without a pause; a size
(`*Bytes`) a whole number from 0. `columnarLimits` of `@leyyo/columnar` checks them: options in code
at `.attach()`, a config section at its load (`validate`), with `leyyo.columnar.invalid-options`.

## When a connection opens (2026-11-27, broker-308)

- `ColumnarHost` reads and checks the config of every attached connection at bootstrap, so a
  missing or wrong key stops the start whether the connection opens then or not. It registers each
  with `connections` of `@leyyo/core` (`ConnectionSpec`: `open`, `probe`, `unavailable`,
  `direction`, `isEager`) and starts them: an eager connection opens at bootstrap, any other is
  idle until its first `execute`, `insert`, `ping`, `getRecord` or `setRecordIf`, which opens it
  through `connection.ensureOpen()` (`openOnFirstUse` of the base; concurrent first calls share
  one open). The health check of an idle connection is `UP` without a ping, and the ping never
  opens it.
- A columnar database is `outbound` (`static direction` of `ColumnarBase`): it only takes the
  application's calls, so nothing inbound needs it open at start.
- Which connection is eager: `COLUMNAR_EAGER` (`ColumnarConfig`, `COLUMNAR_CONFIG`, for every
  connection) wins; else the connection's own `eager` (option, or `COLUMNAR_{DRIVER}_EAGER`,
  `COLUMNAR_{DRIVER}_{NAME}_EAGER` for a named one); else the driver's `eagerOf(options)`, which
  is `static defaultEager` (`false` on `ColumnarBase`). `$leyyo.isEager()` gives the result once
  the config is loaded.
- DuckDB overrides `eagerOf`: a database in memory (`file: ':memory:'`), the memory implementation
  of the base (decision 20), opens at bootstrap unless its `eager` says otherwise; it reads no
  server and no secret, so its `native` reads right after the start.
- A driver loads its library in `open()` with `await import(...)` (types with `import type`) and
  re-exports it only from `@leyyo/columnar-{driver}/sdk`; the main entry no longer exports
  `duckdb`, `clickhouse`, `bigquery`, `snowflake`, `databricks` or `redshiftData` (breaking). A
  process whose connection never opens never loads the library. Redshift loads the Data API client
  only for a `data-api` connection and `pg` only for a `cluster` one; Snowflake turns the SDK's log
  off once, when it loads it; ClickHouse maps its client's errors by their class name, so mapping
  needs no loaded library. Druid and Pinot have no library of their own.
- A first open that fails fails that call: a required connection tries again on its next call, an
  optional one is marked down and reopened in the background, as at bootstrap. After shutdown
  nothing opens a connection again.
- `native` before the open throws `leyyo.columnar.not-open`, whose fix names `connect()`, a call
  first, or `eager: true`.
- The migrations and seeds of `@leyyo/columnar-migrate` that run at start open only the
  connections they have steps for.
- A connection attached after `ColumnarHost.connect` ran (2026-12-23, record-39 of
  leyyo/common-mono; decided by proposal, by the session that works the todo, not by the user yet;
  the same design as `CacheHost` of cache-mono and `SearchHost` of search-mono): the host takes in
  what is attached late, instead of the application declaring `before: [ColumnarHost]` on its hook
  (which works, and stays allowed). Before, such a connection was never registered with
  `connections`, had no health check, was never opened when eager, and its first call failed. The
  pool tells the host of every attach through its own watch, `columnars.$leyyo.watch`
  (`createAttachWatch` of `@leyyo/core` 2.0.269, the floor of the base since; the host watches from
  the moment it took its list until its shutdown hook). The host registers it with `connections` in
  the attach itself, so its first call opens it whichever hook uses it first, and gives it its
  health check; reading its config and `connections.start` (the open of an eager one) run in the
  background. `ColumnarHost.connectLate`, a hook of `ready` and of `verify` (after every ready
  hook), waits for them and throws the first failure, so a wrong config or an eager required one
  that cannot open fails the start with its own error. After `verify` nothing waits: the failure is
  logged as an error (`A columnar connection attached after the start failed`) and the call fails
  with it; the next one tries again. The shutdown hook closes everything attached, late ones
  included, and ends the watch: one attached after it is not opened (columnar-t264 … columnar-t266).
  Not covered: a host that is itself first loaded inside a hook (a plain `import()` with no static
  import of `@leyyo/columnar` anywhere) has no bootstrap hook in that start, so nothing watches.
  Known limit, kept on purpose: a connection attached while the application runs gets no decorated
  classes.
- A connection attached after the steps of the start ran is warned of (2026-12-23, record-39 of
  leyyo/common-mono; decided by proposal, by the session that works the todo, not by the user yet;
  the warning of the sql, document and search migrate hosts). The start has one pass:
  `ColumnarMigrateHost.migrate` runs the migrations once and `ColumnarSeedHost.seed` the seeds once,
  at the end of bootstrap, over the list of that moment; a connection attached after a pass (inside
  a later hook, or while the application runs) gets none of that pass, as before. What changed is
  that it is no longer silent: `ColumnarMigrateHost.migrate` (not in a task) observes the pool's
  watch (`observe` of `AttachWatch`, `@leyyo/core` 2.0.270: told after the base host took the
  connection, cannot refuse or break the attach), and an attach after a pass logs the developer
  warning `leyyo.columnar.migrate.late.source` (`skipped`: `migrations` once the migrate pass ran,
  `seeds` once the seed pass ran; `hint`, `fix`), once per name. So one attached in a bootstrap hook
  between the two passes is warned of its migrations only: it still gets its seeds, unmigrated,
  which the late passes of sql, document and search fix and this host does not (left in record-39).
  Not a warning when neither `COLUMNAR_MIGRATE_ON_START` nor `COLUMNAR_SEED_ON_START` is on: the
  check of the history alone would make every application that attaches at runtime warn. No counts
  of pending steps: they need the history, so an open connection, and the warning opens nothing. The
  base host's `unwatch()` at shutdown ends the observer. The fix is
  `columnarMigrate.migrate(['--<tech>', name])` after the attach. The floor of `@leyyo/core` in the
  migrate package is 2.0.270 for it (was 2.0.185) (columnar-t266).
  Changed the next day (below): only one attached while the application runs is still warned of.
- A connection attached after `ColumnarMigrateHost.migrate` ran gets its steps in the same start
  (decided by proposal (2026-12-24); record-39 of leyyo/common-mono). Before, one attached in a
  later bootstrap hook still got its seeds, on a schema that was never migrated. `createStartRuns`
  of `@leyyo/migrate` remembers which connections had their steps, and the hosts only call it:
  `ColumnarMigrateHost.migrate` runs the first pass, `ColumnarSeedHost.seed` (end of bootstrap)
  first migrates (or checks) what was attached since, whether the seeds are on or not, and
  `ColumnarMigrateHost.finish` (`@OnVerify`) does both for what a ready hook attached, before the
  application counts as running. The lock, the history, `COLUMNAR_MIGRATE_SHOULD_CHECK` and a
  failing step (it stops the start) are those of an early connection, since every pass goes through
  `migrateRunner`. Without a late connection a later pass reads the list and nothing else. In a task
  all three do nothing: the task runs after the bootstrap stage, over everything attached by then.
  While the application runs nothing runs by itself, since no start is left to fail; the warning
  `leyyo.columnar.migrate.late.source` stays for it. The logic is in `@leyyo/migrate` and not here,
  one copy for the areas (columnar-t268, columnar-t269).
- An optional connection that is down at start stops nothing (2026-12-24; `createStartRuns` of
  `@leyyo/migrate` 2.0.32, the floor of the migrate package). Before, its failed run stopped a start
  with `COLUMNAR_MIGRATE_ON_START`, although `.optional()` promises the opposite. The others get
  their steps; its own run on its return (`Connection.onRestore`), migrations before seeds. The
  optional state is read from `connections` under the area name `columnar`, the one `ColumnarHost`
  registers with (columnar-t270, columnar-t271).
- The contract suite and the tests that need a connection open at bootstrap configure
  `eager: true`.
