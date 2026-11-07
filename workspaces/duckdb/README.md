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
import { DuckdbDatabase } from '@leyyo/columnar-duckdb';

const scratch = DuckdbDatabase.create('scratch')
  .columnar({ queryTimeoutMs: 10_000 })
  .duckdb({ file: './data/scratch.duckdb', config: { threads: '4' } }) // `:memory:` in memory
  .attach();

await scratch.execute('SELECT * FROM read_parquet($path) WHERE id = $id', { path, id: 7 });
await scratch.insert('main.events', [{ id: 1, kind: 'click' }]);
```

Parameters are `?` or `$1` (an array) or `$name` (an object). `insert` goes through DuckDB's
appender: the columns come from the table, a missing one gets its default. `native` is the
`DuckDBConnection`; a statement longer than `queryTimeoutMs` is interrupted.
