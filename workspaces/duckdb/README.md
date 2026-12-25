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

       ░██                    ░██             ░██░██
       ░██                    ░██             ░██░██
 ░████████░██    ░██ ░███████ ░██    ░██░████████░████████
░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██░██    ░██
░██    ░██░██    ░██░██       ░███████ ░██    ░██░██    ░██
░██   ░███░██   ░███░██    ░██░██   ░██░██   ░███░███   ░██
 ░█████░██ ░█████░██ ░███████ ░██    ░██░█████░██░██░█████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 duckdb
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@duckdb/node-api).

# @leyyo/columnar-duckdb

The DuckDB driver of `@leyyo/columnar`, on `@duckdb/node-api`. DuckDB runs inside the process, in
a file or in memory. Applications import the library from `@leyyo/columnar-duckdb/sdk` (`duckdb`)
and never install it themselves.

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/columnar-duckdb` loads no `@duckdb/node-api` (nor its native binding; columnar-t225). It is re-exported
from the `/sdk` entry only; an application that imported `duckdb` from `@leyyo/columnar-duckdb`
changes the import (breaking):

```ts
import { duckdb } from '@leyyo/columnar-duckdb/sdk'; // was: import { duckdb } from '@leyyo/columnar-duckdb'
```

```ts
import { COLUMNAR_DUCKDB_CONFIG, ColumnarDuckdb } from '@leyyo/columnar-duckdb';

ColumnarDuckdb.configure(COLUMNAR_DUCKDB_CONFIG); // COLUMNAR_DUCKDB_*
const scratch = ColumnarDuckdb.create('scratch')
  .configure({ file: './data/scratch.duckdb', queryTimeoutMs: 10_000 }) // `:memory:` in memory
  .native({ threads: '4', memory_limit: '1GB' }) // the configuration of DuckDB; optional
  .attach();

await scratch.execute('SELECT * FROM read_parquet($path) WHERE id = $id', { path, id: 7 });
await scratch.insert('main.events', [{ id: 1, kind: 'click' }]);
```

The options are `file` (`:memory:` for a database in memory), `isReadOnly`, `queryTimeoutMs` and
`eager`; from the config they are `COLUMNAR_DUCKDB_FILE`, `COLUMNAR_DUCKDB_IS_READ_ONLY`,
`COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS` and `COLUMNAR_DUCKDB_EAGER`, read at bootstrap (a connection
named other than `main` reads `COLUMNAR_DUCKDB_{NAME}_*`). `.native(...)` takes the configuration of
DuckDB (`threads`, `memory_limit`, ...); `access_mode` from `isReadOnly` wins over it.

A database in a file opens on its first call (`execute`, `insert`, `ping`, a record), and the
driver loads `@duckdb/node-api` then; its config is still checked at start. A database in memory
(`file: ':memory:'`) opens at bootstrap, as the memory implementation of `@leyyo/columnar`: it
reads no server and no secret, so its `native` reads right after the start. `eager` decides
either way (`eager: false` leaves a database in memory for its first call, `COLUMNAR_DUCKDB_EAGER`
opens a file at bootstrap), and `COLUMNAR_EAGER` wins over both (see "When a connection opens" of
`@leyyo/columnar`).

Parameters are `?` or `$1` (an array) or `$name` (an object). `insert` goes through DuckDB's
appender: the columns come from the table, a missing one gets its default, and a key that is no
column of the table is `ColumnarQueryError` (nothing is loaded). A `DATE` or `TIMESTAMP` column
(`_S`, `_MS`, `_NS`, `TIMESTAMPTZ`) takes an ISO 8601 text or a `Date`, as plain JSON gives it;
a time without an offset is UTC, and milliseconds are kept (columnar-t253). `BIGINT`, `HUGEINT` and the other
integers wider than 53 bits come back as strings, so a result is plain JSON and no digit is lost.
`native` is the `DuckDBConnection`, the one connection of the database. Its statements and
inserts run one after another (DuckDB runs one at a time on a connection anyway), so a
transaction, a temporary table, `SET` and `USE` carry from one statement to the next. With
`queryTimeoutMs` (5 minutes when missing, no limit with `0`) the time of a statement starts when it runs, and
when it runs longer the connection's `interrupt()` stops it, never one waiting behind it; it fails
with `ColumnarTimeoutError` (columnar-t144, columnar-t139). A statement interrupted inside a transaction aborts the transaction:
run `ROLLBACK` before the next one.

**Behaviour change (2026-12-24):** `close()` waits for the statements and inserts under way, up to
2 seconds; then it interrupts the running one and refuses those behind it, both with
`ColumnarUnavailableError`, and closes. Closing the library under a running statement ended the
process (Windows) or left the statement and the process hanging (macOS; columnar-t277).

<!-- lists:start -->

## Environment variables

| Key                                | Type                 | Default    | Secret | Aliases |
| ---------------------------------- | -------------------- | ---------- | ------ | ------- |
| `COLUMNAR_DUCKDB_FILE`             | text                 | (required) |        |         |
| `COLUMNAR_DUCKDB_IS_READ_ONLY`     | boolean \| undefined | (optional) |        |         |
| `COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `COLUMNAR_DUCKDB_EAGER`            | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
