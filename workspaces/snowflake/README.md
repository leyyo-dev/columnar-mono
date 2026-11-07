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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-snowflake

The Snowflake driver of `@leyyo/columnar`, on `snowflake-sdk`. Applications import the SDK from
here (`snowflake`) and never install it themselves.

```ts
import { SnowflakeDatabase } from '@leyyo/columnar-snowflake';

const dwh = SnowflakeDatabase.create('dwh')
  .columnar({ queryTimeoutMs: 60_000 })
  .snowflake({ account, username, authenticator: 'SNOWFLAKE_JWT', privateKey, warehouse, database })
  .attach();

await dwh.execute('SELECT * FROM orders WHERE day = ?', ['2026-11-07']);
await dwh.insert('orders', [{ id: 1, day: '2026-11-07' }]);
```

Parameters are positional (`?` or `:1`, an array); DML statements tell `affected`. `insert` binds
every row to one `INSERT`, which the SDK sends through a stage when there are many; a missing
column binds NULL. `queryTimeoutMs` is `STATEMENT_TIMEOUT_IN_SECONDS` of every statement.
`native` is the SDK's `Connection`. The SDK writes no log file of its own (`logLevel: 'OFF'`);
`snowflake.configure(...)` turns it on again.
