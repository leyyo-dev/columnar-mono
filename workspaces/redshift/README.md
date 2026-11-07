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

                        ░██          ░██       ░██    ░████   ░██
                        ░██          ░██             ░██      ░██
░██░████░███████  ░████████ ░███████ ░████████ ░██░████████░████████
░███   ░██    ░██░██    ░██░██       ░██    ░██░██   ░██      ░██
░██    ░█████████░██    ░██ ░███████ ░██    ░██░██   ░██      ░██
░██    ░██       ░██   ░███       ░██░██    ░██░██   ░██      ░██
░██     ░███████  ░█████░██ ░███████ ░██    ░██░██   ░██       ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 redshift

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-redshift

The Amazon Redshift driver of `@leyyo/columnar`, in two modes: over the PostgreSQL protocol with
the `pg` of `@leyyo/sql-postgres` (a peer dependency, so the process keeps one `pg`), or through
the Redshift Data API (`@aws-sdk/client-redshift-data`, re-exported as `redshiftData`).

```ts
import { RedshiftDatabase } from '@leyyo/columnar-redshift';

// A cluster or a serverless endpoint, with a pg pool; the port is 5439 when missing.
const rs = RedshiftDatabase.create('rs')
  .redshift({ host, database, user, password, ssl: true, max: 10 })
  .attach();
await rs.execute('SELECT * FROM orders WHERE id = $1', [7]);

// The Data API: no connection to keep, IAM credentials, statements awaited by polling.
const rsData = RedshiftDatabase.create('rs-data')
  .dataApi({ workgroupName: 'analytics', database: 'dev', client: { region: 'eu-west-1' } })
  .attach();
await rsData.execute('SELECT * FROM orders WHERE id = :id', { id: 7 });
```

`mode` is `cluster` or `data-api`; `native` is pg's `Pool` or the `RedshiftDataClient`. Exactly
one of `.redshift(...)` and `.dataApi(...)`; the Data API needs exactly one of `workgroupName`
and `clusterIdentifier`. On the Data API parameter values are sent as text and are never null
(write `NULL` into the statement). `insert` writes multi-row `INSERT`s; a missing column gets its
default. `queryTimeoutMs` is pg's `statement_timeout`, or cancels the Data API statement.
