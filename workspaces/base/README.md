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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 analytics
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/columnar

The columnar base of the Leyyo platform for Node.js. A driver (`@leyyo/columnar-duckdb`,
`@leyyo/columnar-clickhouse`, ...) creates a named connection; this package gives every
connection the same setup, the same `execute` and `insert` and the same errors, and puts them
into the lifecycle and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectColumnar, type ColumnarBase } from '@leyyo/columnar';
import { COLUMNAR_CLICKHOUSE_CONFIG, ColumnarClickhouse } from '@leyyo/columnar-clickhouse';

ColumnarClickhouse.create('events') // `main` without a name
  .configure(COLUMNAR_CLICKHOUSE_CONFIG) // COLUMNAR_CLICKHOUSE_EVENTS_*, or the options themselves
  .attach(); // opens on its first call (at bootstrap when eager), closes at shutdown

@Injectable()
class EventService {
  @InjectColumnar('events')
  accessor db!: ColumnarBase;
  @InjectColumnar(ColumnarClickhouse, 'events')
  accessor ch!: ColumnarClickhouse; // typed `native`

  async daily(day: string): Promise<unknown[]> {
    const { rows } = await this.db.execute(
      'SELECT kind, count() AS total FROM events WHERE day = {day:Date} GROUP BY kind',
      { day },
    );
    return rows;
  }

  async record(events: { day: string; kind: string }[]): Promise<void> {
    await this.db.insert('events', events);
  }
}
```

| Member                                                | What it does                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| `execute(sql, params?)`                               | one statement, parameters as the database writes them; `{ rows }` |
| `insert(table, rows)`                                 | loads rows, keyed by column name, through the bulk path           |
| `native`                                              | the library's client, for everything else                         |
| `mapError(e, op?)`                                    | turns an error of `native` into the classes below                 |
| `columnars.get(name?)`, `columnars.get(Class, name?)` | the connection of a name, typed by its class                      |

`insert` takes the table as `table`, `schema.table` or `catalog.schema.table`, each part
`[A-Za-z_][A-Za-z0-9_$]*` without quotes; any other name is the developer error
`leyyo.columnar.invalid-table`, before anything is sent. The driver quotes each part in its
dialect, folded the way the database folds an unquoted name (lowercase on Redshift, uppercase on
Snowflake), so it names the same table. BigQuery, which takes the parts through its API, also
takes project ids with dashes.

`execute` gives `affected` only where the database tells it, and 64-bit and wider integers as
strings in every driver, so a result is plain JSON. A driver whose session can expire (Snowflake,
Databricks) opens a new one when it is lost and runs a read (`SELECT`, `SHOW`, `DESCRIBE`,
`EXPLAIN`) again on it; a write or an insert fails and the next call uses the new session.
`close` waits for an open still in flight and closes its client; a connection that fails to close
at shutdown is logged as a warning. The shared limits have defaults (`COLUMNAR_LIMIT_DEFAULTS`,
`0` turns each off): `queryTimeoutMs` 5 minutes where the database has no bound of its own,
`maxResponseBytes` 64 MiB for the answers of the drivers over HTTP, and `cancelTimeoutMs` 5 s for
the cancel a driver sends when the client gave up on a statement the server would go on with
(ClickHouse, Druid, Redshift's Data API); the caller never waits for it, and one that fails is
logged as a warning (columnar-t68, columnar-t180). Errors:
`ColumnarUnavailableError` (503), `ColumnarTimeoutError` (504: a statement that did not finish in
time), `ColumnarQuotaError` (429: a limit of the database), `ColumnarAuthenticationError`
(500: refused credentials or rights, a problem of the setup), `ColumnarQueryError` and
`ColumnarDatabaseError` for anything else. The original error is the
cause.

`@leyyo/columnar-testing` has `columnarSuite`, the tests every driver passes.

## Hooks

`columnars.hook(...)` attaches a hook, so an application that comes later (a registry, a server of
its own) learns which connections the service opens and closes (`docs/hooks.md` of
leyyo/common-mono). It takes a `ColumnarHook` (`opened`, `closed`) or a `HookTransport` of
`@leyyo/core`, whose `send` gets the channels `columnar.opened` and `columnar.closed`:

```ts
columnars.hook({ opened: (e) => registry.opened(e), closed: (e) => registry.closed(e) });
columnars.hook(transport, { digestKey: { id: 'k1', secret: hookKey } }); // a HookTransport
```

`opened` (`SourceOpened` of `@leyyo/core`) tells the area, the driver, its class and the name;
whether options or a config were given (with the config's section and where each key came from,
never a value); the resolved options with every `@Secret()` field of the driver's config as an
HMAC-SHA256 digest made with `digestKey` (left out without a key); the fields only code gives, named
in `omitted`; whether `.native(...)` was given (never its values; columnar-t245, columnar-t100). `closed` (`SourceClosed`) tells
how long the connection was open.

A hook is attached at three levels (section 1.1 of `docs/hooks.md` of leyyo/common-mono):
`sourceHooks.hook(h)` of `@leyyo/core` for every data source of the process, `columnars.hook(h)` for
every columnar connection, and `.hook(h)` of a setup for that connection only. A connection with
hooks of its own sends its events only to them and skips the defaults (every data source, the
area); a default attached with `{ override: true }` takes its events too, and its own hooks are
skipped then. `.hook(...)` is the one setup method that may be called several times; each call
adds a hook:

```ts
ColumnarClickhouse.named('reports').configure(ColumnarClickhouseConfig).hook(auditHook);
```

A hook runs after the work and is never awaited by it; a failing hook is logged and dropped, so it
never fails `connect` or `close` (columnar-t243, test-t32). Nothing is built while no hook is attached. Only the application
attaches.

## When a connection opens

A connection opens on its first call unless it is eager:

| Connection                                                                        | Opens                                                                  |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| eager: `.configure({ eager: true })`, `COLUMNAR_{DRIVER}_EAGER`, `COLUMNAR_EAGER` | at bootstrap                                                           |
| DuckDB in memory (`file: ':memory:'`), unless `eager: false`                      | at bootstrap (see `@leyyo/columnar-duckdb`)                            |
| any other                                                                         | on its first `execute`, `insert`, `ping`, `getRecord` or `setRecordIf` |

```ts
ColumnarClickhouse.configure(COLUMNAR_CLICKHOUSE_CONFIG); // checked at start, opened by its first call
ColumnarBigquery.named('dwh').configure({ ...options, eager: true }); // opened at bootstrap
```

- The config of every connection is read and checked at bootstrap, opened or not: a missing or
  wrong key stops the start (`ConfigLoadError`) though nothing connects.
- A connection may be attached later than that: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config, loaded with `await import(...)`), or while the
  application runs. `ColumnarHost` takes it in as it is attached, nothing to declare: its first call
  opens it, it has its health check and closes at shutdown. During the start its config is checked
  and an eager one opened before the application runs, so a wrong key or an unreachable server still
  stops the start (the `ready` or `verify` hook `ColumnarHost.connectLate`); while the application
  runs such a failure is logged as an error and the call fails (columnar-t264 … columnar-t266).
  `@OnBootstrap({ before: [ColumnarHost] })` is not needed for it (it works too).
- A config reference the driver cannot read is a developer error with core's keys, the same in every
  area: `leyyo.core.config.no-config` when the setup is built (`.attach()`, or the start for a setup
  that is not attached) and the driver has no config, so it takes options only, or its config is not
  a `@Config` class (for a name other than `main`); `leyyo.core.config.wrong-config` when the
  options are read at start and the reference names another driver's config. Both carry `area`
  (`columnar`) and `name` (the connection) in their params; `wrong-config` adds `expected` and
  `actual`, the two config classes.
- **Behaviour change (2026-12-25):** an open that a caller gives up at `CONNECTIONS_OPEN_TIMEOUT_MS` is
  aborted: it fails at once with `ColumnarUnavailableError` (reason `aborted`), the next call opens again instead
  of waiting for the hung one, and a client that still opens later is closed (columnar-t281, columnar-t282). A caller that joins an open in flight
  gives up at its own `signal`, while the open goes on (columnar-t288).
  The late client closes only what it opened, never the client or the database of the live one
  (Databricks columnar-t286, DuckDB columnar-t287).
- A connection that opens on its first call loads its driver's library then (the driver imports it
  with `await import(...)`), so a process whose connection is never used never loads
  `@duckdb/node-api`, `@clickhouse/client`, `@google-cloud/bigquery`, `snowflake-sdk`,
  `@databricks/sql`, `@aws-sdk/client-redshift-data` or `pg` (columnar-t225, columnar-t249). That first call pays the connect and
  the load, and a wrong password or an unreachable server shows on it, not at start. Concurrent
  first calls share one open.
- A first open that fails costs that call: a required connection fails it with the mapped error
  (`ColumnarUnavailableError` for a refused connection) and tries again on its next call; an
  optional one is marked down, fails its calls at once and is opened again in the background (see
  "Optional connections").
- `COLUMNAR_EAGER` (`ColumnarConfig`, `COLUMNAR_CONFIG`) wins over `COLUMNAR_{DRIVER}_EAGER` and
  `eager` of every connection: `true` opens every connection at bootstrap, `false` leaves every one
  for its first call, DuckDB in memory too. Turn it on where a late credential error or the cost of
  the first call matters more than a faster start.
- A connection named other than `main` reads its own key, `COLUMNAR_{DRIVER}_{NAME}_EAGER`
  (`COLUMNAR_BIGQUERY_DWH_EAGER`).
- `.native` of a connection that has not opened yet throws `leyyo.columnar.not-open`: read it after
  a call on the connection, `await columnars.get('dwh').connect()` before it, or make the
  connection eager.
- The migrations and seeds of `@leyyo/columnar-migrate` that run at start open only the
  connections they have steps for.
- After shutdown nothing opens a connection again: its calls fail with `ColumnarUnavailableError`.
- `connection.$leyyo.isEager()` tells what the settings decided, once the config is loaded.

### Connection scope

`connectionScope` of the options (`ColumnarOptions`, a `ColumnarConnectionScope`) says how long the
client lives: `process` (the default) opens it once (at bootstrap when a connection is eager, else
on its first call) and shares it with every call until shutdown, so `native` is one object for the
process. `request` is for runtimes that forbid reusing a socket across requests (Cloudflare
Workers): one client per request, so `native` belongs to the request that reads it and is never
kept in a field or across requests. `connection.connectionScope` tells the scope, once the config
is loaded for a connection that reads its config.

- It is given in code only (`.configure({ connectionScope })`): no driver config reads it, since it
  follows the runtime, not the deployment.
- Every driver runs `process` only today, DuckDB included. `request` on one is the developer error
  `leyyo.columnar.unsupported-scope`, never ignored: at `.attach()` for options in code, or at start
  when a driver turns the values of its config into options that ask for it (columnar-t228). A driver that runs per
  request adds `request` to its `connectionScopes`.
- A request connection never opens at start: `eager: true` with it is the developer error
  `leyyo.columnar.eager-request` at `.attach()`, `COLUMNAR_EAGER=true` the same at start; a
  driver's own default eagerness (DuckDB in memory) is ignored under `request` (columnar-t229).
- The scope does not change when a connection opens: a `process` connection is still left for its
  first call unless it is eager.

## Optional connections

Every connection is required: an eager one that cannot open at bootstrap stops the start, and one
left for its first call fails that call. A connection the application can run without says so
where it is defined:

```ts
ColumnarClickhouse.named('reports').configure(REPORTS_CONFIG).optional();
```

When it cannot open (at bootstrap or on its first call), it is logged once as down (`connections` of `@leyyo/core`) and tried again
in the background; its operations fail at once with `ColumnarUnavailableError` until it is back,
logged once too. An operation that fails with `ColumnarUnavailableError` marks it down the same
way; no other class does (a timeout, a limit or a refused right fails only that statement). Its health check shows `required: false`,
and `usedBy` lists the classes that inject it (`@InjectColumnar`).

## Health and metrics

`ColumnarHost` registers a non-critical health check per connection, `columnar-<name>` (`ping()`,
`SELECT 1`), in `healthChecks` of `@leyyo/core`; an optional connection that has not opened yet is
`UP` (`connection: idle`) without a ping, which never opens it, while a required one is opened by
its check, so a server that is down reads `DOWN` before the first call (columnar-t223), and `columnarMetrics` measures the operations
through `metricFactory` of `@leyyo/core`, creating its metrics at their first use:

| Metric                                | Labels                       |
| ------------------------------------- | ---------------------------- |
| `columnar_operations_total`           | `connection`, `op`, `result` |
| `columnar_operation_duration_seconds` | `connection`, `op`           |

`op` is `connect`, `execute`, `insert` or `ping` (the health check, kept apart from `execute`);
`result` is `ok` or `error`. They are measured in the base, so every driver has them. The labels
never hold the statement, its values or a table (columnar-t76).

The package never depends on `@leyyo/app-infra`: when the application imports it, it plugs
itself into these contracts, runs the checks and serves the metrics; without it nothing is checked
or measured (columnar-t244). A test plugs the recorder of `testTool.infra()` (`@leyyo/core/testing`) instead.

## Records

A record is a small keyed text the driver keeps in a table of its own (`leyyo_columnar_records`), for
leases and locks across processes; `@leyyo/columnar-migrate` keeps its history and its lease in
two of them.

```ts
const taken = await db.setRecordIf('lease:nightly-rollup', undefined, `${pod}|${until}`);
const holder = await db.getRecord('lease:nightly-rollup');
```

- `setRecordIf(key, expected, next)` writes only while the record holds `expected` (`undefined`:
  while it is missing), atomically; `next` `undefined` removes it. A conflict of the database
  (`ColumnarConflictError`) is `false`, as a value that differs is.
- Keys are letters, digits and `:._-`, at most 200 characters (`leyyo.columnar.invalid-record-key`).
- Each driver writes atomically in its own way: one statement on DuckDB's one connection, insert
  deduplication on ClickHouse, a `MERGE` and an `UPDATE` / `DELETE` counted by their rows on
  Snowflake, BigQuery, Redshift and Databricks (with their conflicts as `false`).
- Druid and Pinot have none (`leyyo.columnar.no-compare-and-set`).
- The shared suite checks them (`[n.5] records`, `records: false` for a driver without them).

## Testing without a server

The memory implementation of the columnar base (the leyyo rule `prv.6.8`) is DuckDB in memory,
`@leyyo/columnar-duckdb` with `file: ':memory:'`: an embedded engine with real SQL, `execute`
and `insert`, so applications and packages test their columnar code without a server. The
shared suite runs against it on every test run.

```ts
import { ColumnarDuckdb } from '@leyyo/columnar-duckdb';

ColumnarDuckdb.named('events').configure({ file: ':memory:' });
```

A database in memory opens at bootstrap (it reads no server and no secret), so its `native` reads
right after the start; `eager: false` leaves it for its first call.

Its SQL is DuckDB's, not that of the production database: a test that needs the dialect of
ClickHouse, BigQuery or another system runs against that system (see `CONTRIBUTING.md`).

<!-- lists:start -->

## Environment variables

| Key              | Type                 | Default    | Secret | Aliases |
| ---------------- | -------------------- | ---------- | ------ | ------- |
| `COLUMNAR_EAGER` | boolean \| undefined | (optional) |        |         |

`ColumnarConfig` (`COLUMNAR_CONFIG`), for every columnar connection of the process; it wins over
the same key of a driver's config (`COLUMNAR_{DRIVER}_EAGER`) and over `.configure(...)`.

## Errors

The error classes the package defines.

| Error                         | Status | Extends                   | Message                                                                              |
| ----------------------------- | ------ | ------------------------- | ------------------------------------------------------------------------------------ |
| `ColumnarAuthenticationError` | 500    | `BaseError`               | Columnar database {{connection}} refused the credentials or a right ({{op}})         |
| `ColumnarConflictError`       | 409    | `ConflictError`           | Columnar database {{connection}} stopped the statement for a conflict ({{op}})       |
| `ColumnarDatabaseError`       | 500    | `BaseError`               | Columnar database {{connection}} failed ({{op}})                                     |
| `ColumnarQueryError`          | 500    | `BaseError`               | Columnar database {{connection}} could not run the statement ({{op}})                |
| `ColumnarQuotaError`          | 429    | `TooManyRequestsError`    | Columnar database {{connection}} refused the statement: a limit was reached ({{op}}) |
| `ColumnarTimeoutError`        | 504    | `GatewayTimeoutError`     | Columnar database {{connection}} did not finish the statement in time ({{op}})       |
| `ColumnarUnavailableError`    | 503    | `ServiceUnavailableError` | Columnar database {{connection}} is unavailable ({{op}})                             |

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                | Message                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| `leyyo.columnar.duplicate-name`     | A columnar connection of this name is already attached                             |
| `leyyo.columnar.eager-request`      | \<driver> (\<name>) opens a client per request and cannot open at start (\<given>) |
| `leyyo.columnar.invalid-name`       | A columnar connection name is kebab-case                                           |
| `leyyo.columnar.invalid-options`    | The columnar setting \<option> must be \<expected>                                 |
| `leyyo.columnar.invalid-record-key` | Invalid record key: \<key>                                                         |
| `leyyo.columnar.invalid-table`      | A table name of insert is not a plain, optionally dotted, identifier               |
| `leyyo.columnar.missing-options`    | A columnar setup needs .configure(...) before .attach()                            |
| `leyyo.columnar.no-compare-and-set` | \<tech> (\<name>) cannot write a record atomically                                 |
| `leyyo.columnar.no-insert`          | This columnar database loads rows only through its own ingestion                   |
| `leyyo.columnar.no-params`          | This columnar database takes no parameters; write the values into the statement    |
| `leyyo.columnar.not-found`          | No columnar connection of this name                                                |
| `leyyo.columnar.not-open`           | The native client exists once the connection is open                               |
| `leyyo.columnar.unsupported-scope`  | \<driver> (\<name>) does not run with the connection scope \<scope>                |
| `leyyo.columnar.wrong-class`        | The columnar connection of this name is of another class                           |

## Literals

| Type                      | List                           | Values               |
| ------------------------- | ------------------------------ | -------------------- |
| `ColumnarConnectionScope` | `ColumnarConnectionScopeItems` | `process`, `request` |

<!-- lists:end -->
