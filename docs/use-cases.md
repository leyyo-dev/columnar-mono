# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of `common-mono/docs/todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings and why it is shaped this way.

## Eight analytical databases behind one thin layer (2026-11-07)

**Situation.** A product writes its events to ClickHouse, the finance team keeps its warehouse in
BigQuery, and a customer insists on Snowflake. Each client opens, closes, times out and fails in
its own way, and the reporting service needs all three.

**In NestJS.** There is no official module. Teams use `@clickhouse/client`,
`@google-cloud/bigquery` or `snowflake-sdk` directly, or a community module that wraps a single
client, and write the lifecycle, the health check and the error mapping for each.

**What Leyyo offers.** `@leyyo/columnar` and eight drivers (DuckDB, ClickHouse, BigQuery,
Snowflake, Redshift, Databricks, Druid, Pinot), each a `ColumnarBase` with the same three ways in:
`execute` for statements, `insert` for bulk loads, `native` for everything else.

```ts
const events = ColumnarClickhouse.create('events').configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
const dwh = ColumnarBigquery.create('dwh').configure({ projectId, location: 'EU' }).attach();

const { rows } = await events.execute('SELECT count() AS n FROM hits WHERE day = {day:Date}', {
  day: '2026-11-07',
});
await dwh.insert('analytics.daily', [{ day: '2026-11-07', hits: rows[0].n }]);
```

**What it brings.**

- One way to set up, inject, test and monitor every analytical store of a company.
- The SQL stays the database's own: parameters are written as each database writes them
  (`{name:Type}`, `@name`, `$1`, `:name`), with no rewriting layer to learn or to fight.
- Snowflake, the Redshift Data API and Databricks have not run their suites on a real account
  yet, and BigQuery only on its emulator (todo [2], `acc`).

**Why it is shaped this way.** It is a thin layer on purpose, not a query builder or an ORM: an
analytical query is written for its engine, and what the drivers share is the connection, the
envelope of the result and the errors.

**columnar-u13**

## A base of its own, not the SQL base (2026-11-07)

**Situation.** It is tempting to treat ClickHouse or BigQuery as one more SQL database.

**In NestJS.** TypeORM and Sequelize reach some analytical engines through dialects of uneven
quality, with transactions, constraints and migrations that these engines do not have.

**What Leyyo offers.** `@leyyo/columnar` has the shape of `@leyyo/sql` (setup, pool, host,
`@InjectColumnar`) but its own methods and errors: no constraints, deadlocks or row counts to
promise, but quotas, slot limits, bytes-scanned limits and bulk inserts.

**What it brings.**

- The API promises only what analytical engines do: `affected` is there only where the system
  tells it (BigQuery, Snowflake, Databricks DML).
- A team that knows `@leyyo/sql` knows how to set up a columnar connection.

**columnar-u14**

## Bulk insert as a first-class call (2026-11-07)

**Situation.** Analytical databases want rows in bulk: one row per `INSERT` is slow everywhere and
costly on BigQuery. Each engine has its own bulk path (ClickHouse `JSONEachRow`, the DuckDB
appender, BigQuery `insertAll`, multi-row `INSERT`s).

**In NestJS.** Each team finds the bulk path of its client and writes it.

**What Leyyo offers.** `insert(table, rows)` takes plain objects keyed by column name and uses
each engine's bulk path. The table name is checked in the base (one to three dotted parts) and
quoted by the driver, so it never becomes part of the statement's text. Druid and Pinot load rows
only through their own ingestion; they set `hasInsert` to `false`, and the base refuses `insert`
with `leyyo.columnar.no-insert`.

**What it brings.**

- The fast path is the default path.
- A missing column gets its default; a table name cannot inject SQL.
- A call that the engine cannot do fails at once with a clear key, not with a confusing answer of
  the server.

**columnar-u15**

## No integer loses a digit (2026-11-15)

**Situation.** A count or an id in a 64-bit column comes back as a JavaScript number and silently
loses its last digits beyond 2^53. Every client handles it differently, and some not at all.

**In NestJS.** Each team finds the setting of its client, if the client has one.

**What Leyyo offers.** In every driver, 64-bit and wider integers come back as strings, so a
result is plain JSON: ClickHouse quotes them, BigQuery uses `wrapIntegers`, DuckDB turns its
`bigint`s into text, Snowflake uses `jsTreatIntegerAsBigInt`, Databricks
`preserveBigNumericPrecision`, Druid and Pinot parse their answers with the source text of each
number, and the Redshift Data API gets a middleware in front of the AWS parser.

**What it brings.**

- No silent data loss, whichever engine answers.
- Results can be sent on as JSON without a custom serializer for `bigint`.

**columnar-u16**

## Timeouts that also stop the work on the server (2026-11-16)

**Situation.** A report query is given 30 seconds. The client gives up, but the query keeps
running on the warehouse, holding a slot and costing money, and the next retry starts a second
copy.

**In NestJS.** Most clients stop waiting but leave the statement running; cancelling it is left to
the team.

**What Leyyo offers.** `queryTimeoutMs` (5 minutes by default where the engine has no bound of its
own) is sent to the server where it can take it (Snowflake, Databricks, BigQuery `jobTimeoutMs`,
Redshift `statement_timeout`); where the client gives up first, the driver cancels the statement
in the background within `cancelTimeoutMs`: ClickHouse with `KILL QUERY ... ASYNC` on the
statement's `query_id`, Druid by its `sqlQueryId`, the Redshift Data API with `CancelStatement`.
A cancel that fails is logged as a warning. On ClickHouse the limit also covers reading the answer: a
select cut while its rows come is a timeout (504) and is killed, never a dropped connection (503).

**What it brings.**

- A timeout frees the warehouse too, not only the caller.
- One option name on every engine; `0` turns a limit off.
- Shutdown never hangs: a connection that has not closed within 8 seconds is named in a warning
  and goes on closing in the background.

**columnar-u17**

## Lost sessions come back on their own (2026-11-07)

**Situation.** Snowflake and Databricks keep a session per connection. After a network blip or an
idle expiry, every call fails until someone restarts the pod.

**In NestJS.** A team writes reconnect logic around its client, and often retries writes that
must not run twice.

**What Leyyo offers.** A driver tells a lost session apart (`isSessionLost`); the base opens a new
client once and runs the statement again only when it only reads (`SELECT`, `SHOW`, `DESCRIBE`,
`EXPLAIN`). A write or an insert fails, and the next call uses the new client. Snowflake also
keeps its session alive with a heartbeat.

**What it brings.**

- Reads heal without a restart.
- Writes are never run twice behind the caller's back.

**columnar-u18**

## One set of errors, throttling a 429 (2026-11-07, 429 since 2026-11-15)

**Situation.** BigQuery reports a quota, Snowflake a concurrency limit, ClickHouse a memory limit,
Druid an HTTP status. A team that wants to back off has to know them all.

**In NestJS.** Library errors pass through as they are.

**What Leyyo offers.** Six classes in `@leyyo/columnar`: `ColumnarUnavailableError` (503),
`ColumnarTimeoutError` (504), `ColumnarQuotaError` (429), `ColumnarAuthenticationError`,
`ColumnarQueryError` and `ColumnarDatabaseError`. ClickHouse errors are mapped by their numeric
codes, since the client's type is not always the name of the code.

**What it brings.**

- One handler for quotas and slot limits on every engine.
- Only a failure of the transport marks a connection down; a slow statement fails alone. Before
  this decision a ClickHouse statement over its timeout took the connection down.

**columnar-u19**

## DuckDB in memory as the test database (2026-11-07)

**Situation.** Tests of a reporting service need an analytical database. A cloud warehouse per
test run is slow and costly; a hand-written fake would need a SQL parser.

**In NestJS.** Teams mock the client or skip the tests.

**What Leyyo offers.** `@leyyo/columnar-duckdb` with `file: ':memory:'` stands in for a memory
database, as SQLite `:memory:` does for `@leyyo/sql`. `@leyyo/columnar-testing` ships
`columnarSuite`, which every driver runs: against DuckDB always, against each server when its keys
are set, with `gaps` for the known differences (the BigQuery emulator, for one).

```ts
const local = ColumnarDuckdb.create('scratch').configure({ file: ':memory:' }).attach();
```

**What it brings.**

- Real SQL in tests, in the process, with no container.
- Every driver is held to the same behaviour.

**Why it is shaped this way.** A store of its own would cover far less than an embedded engine;
the price is that DuckDB's dialect is used, and tests of another dialect run against that system.

**columnar-u20**

## Redshift over the protocol or the Data API, in one package (2026-11-07)

**Situation.** A service inside the VPC talks to a Redshift cluster over the PostgreSQL protocol;
a Lambda-style job outside it can only use the Redshift Data API.

**In NestJS.** Two clients (`pg` and `@aws-sdk/client-redshift-data`), two code paths.

**What Leyyo offers.** `ColumnarRedshift` with `mode: 'cluster'` (the default, on the `pg` of
`@leyyo/sql-postgres`, so the process keeps one copy) or `mode: 'data-api'`, which polls the
statement until it ends.

```ts
const rs = ColumnarRedshift.create('rs').configure({ host, database, user, password }).attach();
const rsData = ColumnarRedshift.create('rs-data')
  .configure({ mode: 'data-api', workgroupName, database, region })
  .attach();
```

**What it brings.**

- One class and one config for both ways in; the caller's code does not change.
- Long-running statements are awaited inside `execute`, bounded by `queryTimeoutMs`.

**columnar-u21**

## Named connections in the lifecycle (2026-11-08)

**Situation.** A service reads from ClickHouse and BigQuery; each connection must be opened,
closed at shutdown and be visible in health checks and metrics.

**In NestJS.** A provider per client and the lifecycle hooks, Terminus indicators and metrics by
hand.

**What Leyyo offers.** The `dsr` pattern: `create(name)`, `.configure(...)`, `.native(...)`,
`.attach()`; the pool `columnars`; `@InjectColumnar`; `ColumnarHost` puts every connection into
the lifecycle: it opens on its first call (at bootstrap when eager) and closes at shutdown.

```ts
class ReportService {
  @InjectColumnar('events')
  accessor events!: ColumnarBase;
  @InjectColumnar(ColumnarBigquery, 'dwh')
  accessor dwh!: ColumnarBigquery;
}
```

**What it brings.**

- A health check per connection (`columnar-<name>`) and the metrics `columnar_operations_total`
  and `columnar_operation_duration_seconds`, without code.
- `columnars.hook(...)` tells hooks and transports when a connection opened or closed, with
  secrets as HMAC digests.
- A connection named `dwh` reads `COLUMNAR_BIGQUERY_DWH_*`, checked at bootstrap; nothing connects
  before its first call, or before bootstrap when it is eager.

**columnar-u22**

## Migrations of an analytical database, one pod at a time (2026-11-20)

**Situation.** Velo's sales warehouse gets a new column for the region, a materialized view of the
sales per region and a demo day for the test environment. Three pods start at once after a deploy;
each would run the same `ALTER TABLE`.

**In NestJS.** There is no migration tool for ClickHouse, BigQuery or Snowflake in the ecosystem;
teams run hand-written scripts in CI, or a tool per database (dbt for models, golang-migrate for
ClickHouse) with its own lock and its own history table.

**What Leyyo offers.** `@leyyo/columnar-migrate`, on the same engine as the SQL, document, wide
column and graph areas: SQL files per connection (`migrations/clickhouse/main/V002__region.sql`)
and steps in code, run by version, once each, with a checksum per file. The history is a
record of `@leyyo/columnar` (`setRecordIf`), written atomically by each driver in its own way
(insert deduplication on ClickHouse, `MERGE` and counted `UPDATE`s elsewhere); the lock is
`migrateLock` of `@leyyo/migrate` in the lock store of `@leyyo/lock` (2026-12-02), so one pod
migrates and the others wait.

```ts
// leyyo migrate columnar --clickhouse   or   COLUMNAR_MIGRATE_ON_START=true
columnarSeeds.define({
  connection: 'main',
  environments: ['test'],
  version: 1,
  name: 'demo-day',
  run,
});
```

**What it brings.**

- One command and one history for every data source of a service.
- No pod runs a step twice, also on databases without locks.
- A pod that does not run them reads the history at start without the lock and warns when it
  holds a step the code lacks (a pod of an older image on a newer schema; 2026-12-18,
  `COLUMNAR_MIGRATE_SHOULD_CHECK`).

**Why it is shaped this way.** The records live in the base so a lease of the application's own
(a nightly rollup that one pod runs) uses them too; Druid and Pinot, which have no DML, refuse them
instead of pretending, since their tables come from ingestion specs deployed with the application.

**columnar-u23** columnar-t256

## A columnar connection that opens on its first call (2026-11-27)

**Situation.** A service attaches a ClickHouse connection for its event dashboards and a Snowflake
warehouse that only a monthly export reads. Its pods start often (autoscaling, deploys), and every
start loads `@clickhouse/client` and `snowflake-sdk`, logs in to Snowflake and runs a check on
both, though most pods never touch the warehouse before they are replaced. A CLI task of the same
image pays the same to run one statement.

**In NestJS.** There is no official module: teams make each client in a provider factory, which
runs when the module starts. The library is imported with the module, and whether the client
connects at start (Snowflake's `connect`, a check query) or on its first query depends on each
client and on the code around it.

**What Leyyo offers.** A connection opens on its first `execute`, `insert`, `ping` or record; its
config is still read and checked at start, with every other section, so a missing key stops the
start. The driver loads its library only when the connection opens, and keeps it out of its main
entry (`@leyyo/columnar-snowflake/sdk`). `.configure({ eager: true })`,
`COLUMNAR_SNOWFLAKE_EAGER` or `COLUMNAR_EAGER` opens it at bootstrap again where that matters
more. DuckDB in memory, the test database, still opens at start.

```ts
ColumnarClickhouse.configure(COLUMNAR_CLICKHOUSE_CONFIG); // checked at start, opened by its first call
ColumnarSnowflake.named('dwh').configure(COLUMNAR_SNOWFLAKE_CONFIG); // COLUMNAR_SNOWFLAKE_DWH_EAGER=true to open it at start

await columnars.get().execute('SELECT 1');
```

**What it brings.**

- A pod that never uses a connection never connects nor loads its library; the start is shorter.
- The health check is `UP` without a ping until the connection opens, so a connection nobody used
  yet never takes a pod out of traffic, and on BigQuery runs no query job.
- Concurrent first calls share one open.
- A first open that fails costs one call: a required connection fails it and tries again on its
  next; an optional one is marked down, fails its calls at once and is opened again in the
  background.
- The cost moves to the first call: it pays the connect and the load, and a wrong secret or an
  unreachable server shows there, not at start. `COLUMNAR_EAGER=true` brings the start-time check
  back without a code change.
- Migrations and seeds at start open only the connections they have steps for.
- A connection attached in a later hook of the start is migrated before it is seeded, before the
  application counts as running; one attached while it runs is warned of (2026-12-24).
- A connection attached later than the start of `ColumnarHost` (inside a bootstrap or a ready hook
  of the application, or while it runs) joins the same way, nothing to declare: its config is
  checked, its first call opens it, an eager one opens at once, and it closes at shutdown
  (2026-12-23).
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API; the open on the
  first call stays as it is.

**columnar-u227** test-t150, test-t158, test-t151, columnar-t224, columnar-t225, columnar-t226, columnar-t264, columnar-t265, columnar-t266, columnar-t268, columnar-t269

**columnar-e230** columnar-t228 — `connectionScope: 'request'` on a driver that runs `process`
only: refused at attach, or at start when the options come from a config, never ignored.

**columnar-e231** columnar-t229 — A driver that lists `request` in its `connectionScopes` runs per
request and still opens on its first call; `eager` with it is refused
(`leyyo.columnar.eager-request`), the option at attach, or `COLUMNAR_EAGER=true` at start.
