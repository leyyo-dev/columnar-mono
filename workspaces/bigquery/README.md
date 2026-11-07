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

░██       ░██
░██
░████████ ░██ ░████████ ░████████░██    ░██ ░███████ ░██░████░██    ░██
░██    ░██░██░██    ░██░██    ░██░██    ░██░██    ░██░███    ░██    ░██
░██    ░██░██░██    ░██░██    ░██░██    ░██░█████████░██     ░██    ░██
░███   ░██░██░██   ░███░██   ░███░██   ░███░██       ░██     ░██   ░███
░██░█████ ░██ ░█████░██ ░█████░██ ░█████░██ ░███████ ░██      ░█████░██
                    ░██       ░██                                   ░██
              ░███████        ░██                             ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 bigquery

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-bigquery

The BigQuery driver of `@leyyo/columnar`, on `@google-cloud/bigquery`. Applications import the
client from here (`bigquery`) and never install it themselves.

```ts
import { BigqueryDatabase } from '@leyyo/columnar-bigquery';

const dwh = BigqueryDatabase.create('dwh')
  .columnar({ queryTimeoutMs: 60_000 })
  .bigquery({ projectId: 'acme-dwh', location: 'EU', dataset: 'sales' }) // ADC without credentials
  .attach();

await dwh.execute('SELECT * FROM orders WHERE day = @day', { day: '2026-11-07' });
await dwh.insert('orders', [{ id: 1, day: '2026-11-07' }]); // `sales.orders`
```

Statements run as query jobs and are awaited; DML statements tell `affected`. Parameters are
`@name` (an object) or `?` (an array); `bigquery.BigQuery.int(n)` gives an INT64 parameter.
`dataset` is the default dataset of statements and of `insert`, whose table is `table`,
`dataset.table` or `project.dataset.table`. `insert` streams the rows (`insertAll`); a missing
column is NULL. `queryTimeoutMs` is the job timeout. `native` is the `BigQuery` client.
