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

       ░██                  ░██       ░██
       ░██                            ░██
 ░████████░██░████░██    ░██░██ ░████████
░██    ░██░███    ░██    ░██░██░██    ░██
░██    ░██░██     ░██    ░██░██░██    ░██
░██   ░███░██     ░██   ░███░██░██   ░███
 ░█████░██░██      ░█████░██░██ ░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 druid

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-druid

The Apache Druid driver of `@leyyo/columnar`, over Druid's SQL API (`POST /druid/v2/sql`) through
the `HttpClient` of `@leyyo/http`. The application attaches an http-client provider.

```ts
import { AxiosProvider } from '@leyyo/http-axios';
import { DruidDatabase } from '@leyyo/columnar-druid';

AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();

const events = DruidDatabase.create('events')
  .columnar({ queryTimeoutMs: 30_000 })
  .druid({ url: 'http://druid-router:8888', context: { priority: 10 } })
  .attach();

await events.execute('SELECT channel, COUNT(*) AS n FROM wiki WHERE __time > ? GROUP BY 1', [
  new Date('2026-11-01T00:00:00Z'),
]);
```

Parameters are positional (`?`, an array) and typed from their values: strings `VARCHAR`,
integers and bigints `BIGINT`, other numbers `DOUBLE`, booleans `BOOLEAN`, dates `TIMESTAMP`.
`queryTimeoutMs` is the `timeout` of the query context. Druid loads rows through its own
ingestion, so `insert` is refused (`hasInsert` is `false`). The client sends no correlation id;
credentials only from `tokenProvider` (a bearer token)
or `basicAuth` (the cluster's basic security, `{ user, password }` or a function), never both.
