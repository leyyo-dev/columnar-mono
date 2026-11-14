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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-duckdb

The DuckDB driver of `@leyyo/columnar`, on `@duckdb/node-api`. DuckDB runs inside the process, in
a file or in memory. Applications import the library from here (`duckdb`) and never install it
themselves.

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

The options are `file` (`:memory:` for a database in memory), `isReadOnly` and `queryTimeoutMs`;
from the config they are `COLUMNAR_DUCKDB_FILE`, `COLUMNAR_DUCKDB_IS_READ_ONLY` and
`COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS`, read at bootstrap (a connection named other than `main` reads
`COLUMNAR_DUCKDB_{NAME}_*`). `.native(...)` takes the configuration of DuckDB (`threads`,
`memory_limit`, ...); `access_mode` from `isReadOnly` wins over it.

Parameters are `?` or `$1` (an array) or `$name` (an object). `insert` goes through DuckDB's
appender: the columns come from the table, a missing one gets its default, and a key that is no
column of the table is `ColumnarQueryError` (nothing is loaded). `BIGINT`, `HUGEINT` and the other
integers wider than 53 bits come back as strings, so a result is plain JSON and no digit is lost.
`native` is the `DuckDBConnection`. With `queryTimeoutMs` each statement runs on a connection of
its own, interrupted when it takes longer, so the interrupt never stops another caller's statement;
the state of a connection (`SET`, a temporary table) does not carry from one such statement to the
next.

<!-- lists:start -->

## Environment variables

| Key                                | Type                 | Default    | Secret | Aliases |
| ---------------------------------- | -------------------- | ---------- | ------ | ------- |
| `COLUMNAR_DUCKDB_FILE`             | text                 | (required) |        |         |
| `COLUMNAR_DUCKDB_IS_READ_ONLY`     | boolean \| undefined | (optional) |        |         |
| `COLUMNAR_DUCKDB_QUERY_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
