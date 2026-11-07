# Later phases

- **Basic auth for Druid and Pinot**: `HttpClient` of `@leyyo/http` sends only `Bearer` tokens;
  Basic auth is being added in leyyo/http-mono (2026-11-07). Once it is published, `.druid(...)`
  and `.pinot(...)` take it and pass it to their client.
- **Query labels**: `.columnar({ labels })` for BigQuery labels, Snowflake query tags and
  ClickHouse `log_comment`.
- **Real accounts**: the Snowflake, Redshift Data API and Databricks suites have not run against
  a real account yet, and BigQuery only on the emulator; run them once credentials exist.
- **Druid ingestion**: an `insert` through an MSQ task (`INSERT ... SELECT ... FROM
TABLE(EXTERN(inline))`, waiting for the task), if a use needs it.
- **BigQuery Storage Write API**: a faster and cheaper `insert` than `insertAll`, with column
  defaults.
- **Snowflake pool**: one connection today; snowflake-sdk's `createPool` when one is not enough.
- **Streams and pages**: large selects as a stream or page by page; until then through `native`.
- **Async jobs as objects**: a BigQuery job, a Snowflake async query or a Redshift Data API
  statement started and awaited later; `execute` waits for them today.
- **Bulk loads from files**: `COPY`, stages, `read_parquet`; through `native` and `execute`.
- **ClickHouse `affected`**: the summary of a command has `written_rows`; mutations
  (`ALTER ... UPDATE`) run in the background and tell nothing.
