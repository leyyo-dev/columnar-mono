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

                                                   ░████░██          ░██
                                                  ░██   ░██          ░██
 ░███████ ░████████  ░███████ ░██    ░██    ░██░████████░██ ░██████  ░██    ░██░███████
░██       ░██    ░██░██    ░██░██    ░██    ░██   ░██   ░██      ░██ ░██   ░██░██    ░██
 ░███████ ░██    ░██░██    ░██ ░██  ░████  ░██    ░██   ░██ ░███████ ░███████ ░█████████
       ░██░██    ░██░██    ░██  ░██░██ ░██░██     ░██   ░██░██   ░██ ░██   ░██░██
 ░███████ ░██    ░██ ░███████    ░███   ░███      ░██   ░██ ░█████░██░██    ░██░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 snowflake
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/columnar-snowflake

The Snowflake driver of `@leyyo/columnar`, on `snowflake-sdk`. Applications import the SDK from
`@leyyo/columnar-snowflake/sdk` (`snowflake`) and never install it themselves.

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/columnar-snowflake` loads no snowflake-sdk (columnar-t250). It is re-exported from the `/sdk` entry only; an
application that imported `snowflake` from `@leyyo/columnar-snowflake` changes the import
(breaking):

```ts
import { snowflake } from '@leyyo/columnar-snowflake/sdk'; // was: import { snowflake } from '@leyyo/columnar-snowflake'
```

```ts
import { COLUMNAR_SNOWFLAKE_CONFIG, ColumnarSnowflake } from '@leyyo/columnar-snowflake';

ColumnarSnowflake.configure(COLUMNAR_SNOWFLAKE_CONFIG); // COLUMNAR_SNOWFLAKE_*
const dwh = ColumnarSnowflake.create('dwh')
  .configure({
    account,
    user,
    warehouse,
    database,
    authenticator: 'SNOWFLAKE_JWT',
    queryTimeoutMs: 60_000,
  })
  .native({ privateKey }) // snowflake-sdk's own connection options; optional
  .attach();

await dwh.execute('SELECT * FROM orders WHERE day = ?', ['2026-11-07']);
await dwh.insert('orders', [{ id: 1, day: '2026-11-07' }]);
```

The options are `account` (required), `user`, `password`, `warehouse`, `database`, `schema`, `role`,
`authenticator`, `queryTimeoutMs` and `eager`; the config reads them from `COLUMNAR_SNOWFLAKE_*`
(`COLUMNAR_SNOWFLAKE_DWH_*` for the connection named `dwh`). A private key, an OAuth token and the
other connection options of snowflake-sdk go to `.native(...)`; where they set what the options set,
the options win and a warning is logged.

The connection opens on its first call (`execute`, `insert`, `ping`, a record), and the driver loads
snowflake-sdk (once per process) then; its config is still checked at start (columnar-t250). `eager: true`
(`COLUMNAR_SNOWFLAKE_EAGER`, or `COLUMNAR_EAGER` for every connection) opens it at bootstrap (see
"When a connection opens" of `@leyyo/columnar`).

Parameters are positional (`?` or `:1`, an array); DML statements tell `affected`. `insert` binds
every row to one `INSERT`, which the SDK sends through a stage when there are many; a missing
column binds NULL. The names of the table and its columns are uppercased, as Snowflake stores an
unquoted name; a column made with quotes in lower case is given in them: `{ '"day"': '2026-11-07' }`
(columnar-t283). `queryTimeoutMs` is `STATEMENT_TIMEOUT_IN_SECONDS` of every statement (5 minutes when missing, the
server's own with `0`).
Integers are read exactly (`jsTreatIntegerAsBigInt`, always on): a column `NUMBER(p, 0)` of more
than 15 digits (`INTEGER` and `BIGINT` are `NUMBER(38, 0)`) comes as a string, a narrower one as a
number, so no digit is lost (columnar-t212).

**Behaviour change (2026-12-25):** `insert` quoted the column names as given, so `{ id: 1 }` named a
column `"id"`, which a table made without quotes does not have, and the insert failed. A table whose
columns were made as `"id"` now needs the quotes in the key.

`native` is the SDK's `Connection`. Its session is kept alive with the SDK's heartbeat
(`clientSessionKeepAlive`, on unless `.native(...)` turns it off); a session that is lost anyway is
opened again and a read runs again on it (a write fails once). The SDK writes no log file of its
own: the driver sets `logLevel: 'OFF'` when it loads the SDK, on the first open.
`snowflake.configure(...)` (`snowflake` from `/sdk`) turns it on again once a connection has opened;
a call before that is overridden by the first open.

## Records

`getRecord` and `setRecordIf` (leases and locks across processes, e.g. of `@leyyo/columnar-migrate`)
keep their values in `leyyo_columnar_records (key, value)` in the schema of the connection, created on first
use. Snowflake enforces no primary key and runs plain `INSERT`s side by side, so a record is taken
with a `MERGE ... WHEN NOT MATCHED THEN INSERT`, changed with an `UPDATE` and removed with a `DELETE`
that name the value read: `MERGE`, `UPDATE` and `DELETE` hold the lock of the table, so they run one
after the other and the second taker finds the key. The count of rows the statement changed says
whether it was written. A statement that gives up waiting for the lock (`000625`) is
`ColumnarConflictError`, which `setRecordIf` answers with `false`. The role needs `CREATE TABLE` on
the schema (or the table created beforehand) and DML on it.

<!-- lists:start -->

## Environment variables

| Key                                   | Type                 | Default    | Secret | Aliases |
| ------------------------------------- | -------------------- | ---------- | ------ | ------- |
| `COLUMNAR_SNOWFLAKE_ACCOUNT`          | text                 | (required) |        |         |
| `COLUMNAR_SNOWFLAKE_USER`             | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_PASSWORD`         | text \| undefined    | (optional) | secret |         |
| `COLUMNAR_SNOWFLAKE_WAREHOUSE`        | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_DATABASE`         | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_SCHEMA`           | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_ROLE`             | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_AUTHENTICATOR`    | text \| undefined    | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_QUERY_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `COLUMNAR_SNOWFLAKE_EAGER`            | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                    | Message                                                     |
| --------------------------------------- | ----------------------------------------------------------- |
| `leyyo.columnar.snowflake.named-params` | Snowflake takes positional parameters (? or :1) as an array |

## Literals

The package defines no literals.

<!-- lists:end -->
