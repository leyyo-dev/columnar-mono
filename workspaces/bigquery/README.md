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
import { COLUMNAR_BIGQUERY_CONFIG, ColumnarBigquery } from '@leyyo/columnar-bigquery';

ColumnarBigquery.configure(COLUMNAR_BIGQUERY_CONFIG); // COLUMNAR_BIGQUERY_*
const dwh = ColumnarBigquery.create('dwh')
  .configure({ projectId: 'acme-dwh', location: 'EU', dataset: 'sales', queryTimeoutMs: 60_000 })
  .native({ keyFilename: '/secrets/dwh.json' }) // the client's own options; ADC without them
  .attach();

await dwh.execute('SELECT * FROM orders WHERE day = @day', { day: '2026-11-07' });
await dwh.insert('orders', [{ id: 1, day: '2026-11-07' }]); // `sales.orders`
```

The options are `projectId`, `location`, `dataset`, `apiEndpoint` and `queryTimeoutMs`; from the
config they are `COLUMNAR_BIGQUERY_PROJECT_ID` (else `GOOGLE_CLOUD_PROJECT`), `_LOCATION`,
`_DATASET`, `_API_ENDPOINT` and `_QUERY_TIMEOUT_MS`, read at bootstrap (a connection named other
than `main` reads `COLUMNAR_BIGQUERY_{NAME}_*`). How to log in (`credentials`, `keyFilename`) and
the other options of the client go to `.native(...)`; without credentials the client uses
Application Default Credentials. The options win over `.native(...)`, with a warning.

Statements run as query jobs and are awaited; DML statements tell `affected`. Parameters are
`@name` (an object) or `?` (an array); `bigquery.BigQuery.int(n)` gives an INT64 parameter.
`dataset` is the default dataset of statements and of `insert`, whose table is `table`,
`dataset.table` or `project.dataset.table`. `insert` streams the rows (`insertAll`); a missing
column is NULL. `queryTimeoutMs` is the job timeout (5 minutes when missing, none with `0`). `native` is the `BigQuery` client.

<!-- lists:start -->

## Environment variables

| Key                                  | Type                 | Default    | Secret | Aliases                |
| ------------------------------------ | -------------------- | ---------- | ------ | ---------------------- |
| `COLUMNAR_BIGQUERY_PROJECT_ID`       | text \| undefined    | (optional) |        | `GOOGLE_CLOUD_PROJECT` |
| `COLUMNAR_BIGQUERY_LOCATION`         | text \| undefined    | (optional) |        |                        |
| `COLUMNAR_BIGQUERY_DATASET`          | text \| undefined    | (optional) |        |                        |
| `COLUMNAR_BIGQUERY_API_ENDPOINT`     | text \| undefined    | (optional) |        |                        |
| `COLUMNAR_BIGQUERY_QUERY_TIMEOUT_MS` | integer \| undefined | (optional) |        |                        |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                 | Message                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `leyyo.columnar.bigquery.table-name` | A BigQuery table is `dataset.table` or `project.dataset.table`, or `table` with a default dataset |

## Literals

The package defines no literals.

<!-- lists:end -->
