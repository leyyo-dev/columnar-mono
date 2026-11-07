# Later phases

- **Phase 3**: `@leyyo/columnar-databricks`, `@leyyo/columnar-druid` and `@leyyo/columnar-pinot`.
- **Query labels**: `.columnar({ labels })` for BigQuery labels, Snowflake query tags and
  ClickHouse `log_comment`.
- **Real accounts**: the Snowflake and Redshift Data API suites have not run against a real
  account yet, and BigQuery only on the emulator; run them once credentials exist.
- **BigQuery Storage Write API**: a faster and cheaper `insert` than `insertAll`, with column
  defaults.
- **Snowflake pool**: one connection today; snowflake-sdk's `createPool` when one is not enough.
- **Streams and pages**: large selects as a stream or page by page; until then through `native`.
- **Async jobs as objects**: a BigQuery job, a Snowflake async query or a Redshift Data API
  statement started and awaited later; `execute` waits for them today.
- **Bulk loads from files**: `COPY`, stages, `read_parquet`; through `native` and `execute`.
- **ClickHouse `affected`**: the summary of a command has `written_rows`; mutations
  (`ALTER ... UPDATE`) run in the background and tell nothing.
