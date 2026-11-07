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

          ░██░██          ░██       ░██
          ░██             ░██       ░██
 ░███████ ░██░██ ░███████ ░██    ░██░████████  ░███████ ░██    ░██ ░███████  ░███████
░██    ░██░██░██░██    ░██░██   ░██ ░██    ░██░██    ░██░██    ░██░██       ░██    ░██
░██       ░██░██░██       ░███████  ░██    ░██░██    ░██░██    ░██ ░███████ ░█████████
░██    ░██░██░██░██    ░██░██   ░██ ░██    ░██░██    ░██░██   ░███       ░██░██
 ░███████ ░██░██ ░███████ ░██    ░██░██    ░██ ░███████  ░█████░██ ░███████  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 clickhouse

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-clickhouse

The ClickHouse driver of `@leyyo/columnar`, on `@clickhouse/client` over HTTP. Applications import
the client from here (`clickhouse`) and never install it themselves.

```ts
import { ClickhouseDatabase } from '@leyyo/columnar-clickhouse';

const events = ClickhouseDatabase.create('events')
  .columnar({ queryTimeoutMs: 30_000 })
  .clickhouse({ url: 'https://ch.example:8443', username, password, database: 'events' })
  .attach();

await events.execute('SELECT count() AS total FROM events WHERE kind = {kind:String}', {
  kind: 'click',
});
await events.insert('events', [{ id: 1, kind: 'click' }]);
```

Parameters are named and typed in the statement (`{name:Type}`) and given as an object. Selects
come back as `JSONEachRow`; 64-bit integers come as strings unless
`output_format_json_quote_64bit_integers` is set to `0`. Other statements run as commands, with no
`affected`. `insert` sends the rows as `JSONEachRow`; a missing column gets its default.
`queryTimeoutMs` sets the client's `request_timeout` and the server's `max_execution_time`.
`native` is the ClickHouse client; the client logs nothing of its own, its errors reach the caller
mapped.
