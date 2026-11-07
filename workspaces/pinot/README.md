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

          ░██                      ░██
                                   ░██
░████████ ░██░████████  ░███████░████████
░██    ░██░██░██    ░██░██    ░██  ░██
░██    ░██░██░██    ░██░██    ░██  ░██
░███   ░██░██░██    ░██░██    ░██  ░██
░██░█████ ░██░██    ░██ ░███████    ░████
░██
░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 columnar
🟩 database
🟩 pinot

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/columnar-pinot

The Apache Pinot driver of `@leyyo/columnar`, over the broker's SQL API (`POST /query/sql`)
through the `HttpClient` of `@leyyo/http`. The application attaches an http-client provider.

```ts
import { AxiosProvider } from '@leyyo/http-axios';
import { PinotDatabase } from '@leyyo/columnar-pinot';

AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();

const metrics = PinotDatabase.create('metrics')
  .columnar({ queryTimeoutMs: 10_000 })
  .pinot({ url: 'http://pinot-broker:8099', queryOptions: { useMultistageEngine: true } })
  .attach();

await metrics.execute(
  "SELECT country, COUNT(*) AS n FROM visits WHERE day = '2026-11-07' GROUP BY country",
);
```

Pinot's SQL API takes no parameters (`hasParams` is `false`): write the values into the
statement. Rows come back keyed by column name. An error of the statement, which the broker
answers with 200 and an `exceptions` list, is mapped by its code. `queryTimeoutMs` is the
`timeoutMs` query option. Pinot loads rows through its own ingestion, so `insert` is refused
(`hasInsert` is `false`). The client sends no correlation id; credentials only from `tokenProvider` (a bearer token)
or `basicAuth` (the cluster's basic security, `{ user, password }` or a function), never both.
