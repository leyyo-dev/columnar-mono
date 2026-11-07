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

       ░██           ░██            ░██               ░██          ░██
       ░██           ░██            ░██                            ░██
 ░████████ ░██████░████████░██████  ░████████ ░██░████░██ ░███████ ░██    ░██░███████
░██    ░██      ░██  ░██        ░██ ░██    ░██░███    ░██░██    ░██░██   ░██░██
░██    ░██ ░███████  ░██   ░███████ ░██    ░██░██     ░██░██       ░███████  ░███████
░██   ░███░██   ░██  ░██  ░██   ░██ ░███   ░██░██     ░██░██    ░██░██   ░██       ░██
 ░█████░██ ░█████░██  ░████░█████░██░██░█████ ░██     ░██ ░███████ ░██    ░██░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 databricks

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-databricks

The Databricks SQL driver of `@leyyo/columnar`, on `@databricks/sql`. Applications import the
library from here (`databricks`) and never install it themselves.

```ts
import { DatabricksDatabase } from '@leyyo/columnar-databricks';

const lake = DatabricksDatabase.create('lake')
  .columnar({ queryTimeoutMs: 120_000 })
  .databricks({
    connection: { host: 'dbc-1234.cloud.databricks.com', path: '/sql/1.0/warehouses/abc', token },
    catalog: 'main',
    schema: 'sales',
  })
  .attach();

await lake.execute('SELECT * FROM orders WHERE day = :day', { day: '2026-11-07' });
await lake.insert('orders', [{ id: 1, day: '2026-11-07' }]);
```

A connection holds one session; `native` is that session. Parameters are `:name` (an object) or
`?` (an array). A DML statement on a Delta table tells `affected`. `insert` writes multi-row
`INSERT`s; a missing column gets its default. `queryTimeoutMs` is the session's
`STATEMENT_TIMEOUT` (SQL warehouses) and the statement's `queryTimeout` (clusters). The library
logs nothing of its own.
