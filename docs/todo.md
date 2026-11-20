# Later phases

- [1][nth] **Query labels**: `.columnar({ labels })` for BigQuery labels, Snowflake query tags and
  ClickHouse `log_comment`.
- [2][acc] **Real accounts**: the Snowflake, Redshift Data API and Databricks suites have not run
  against a real account yet, and BigQuery only on the emulator; run them once credentials exist.
  - The records (`[n.5]`, 2026-11-20) need it most: Snowflake's create is a `MERGE` that must take
    the table lock even when it only inserts, Databricks counts on Delta conflicts of two `MERGE`s
    (`delta.isolationLevel = 'Serializable'`, deletion vectors off), BigQuery on its DML conflicts (a `MERGE` with a `WHEN MATCHED ... DELETE` that never fires,
    so it counts as mutating; the emulator counts no DML rows), Redshift on `LOCK` under snapshot
    isolation and on the counts of a Data API batch;
    `[n.5.4]` (four takers, one wins) tells. A ClickHouse cluster (ReplicatedMergeTree, Cloud) checks
    the deduplication through Keeper and `select_sequential_consistency` of the read-back.
- [3][nth] **Druid ingestion**: an `insert` through an MSQ task
  (`INSERT ... SELECT ... FROM TABLE(EXTERN(inline))`, waiting for the task), if a use needs it.
- [4][nth] **BigQuery Storage Write API**: a faster and cheaper `insert` than `insertAll`, with
  column defaults.
- [5][nth] **Snowflake pool**: one connection today; snowflake-sdk's `createPool` when one is not
  enough.
- [6][nth] **Streams and pages**: large selects as a stream or page by page; until then through
  `native`.
- [7][nth] **Async jobs as objects**: a BigQuery job, a Snowflake async query or a Redshift Data
  API statement started and awaited later; `execute` waits for them today.
- [8][nth] **Bulk loads from files**: `COPY`, stages, `read_parquet`; through `native` and
  `execute`.
- [9][nth] **ClickHouse `affected`**: the summary of a command has `written_rows`; mutations
  (`ALTER ... UPDATE`) run in the background and tell nothing.

## From the notes (user, 2026-11-17)

- [10][low] databricks: `new DBSQLClient({ logger: silent })` with no `'error'` listener
  (`databricks/src/databricks.ts` near 164) silences its errors (audit 3, L8).

## Docs out of date (user, 2026-11-17)

Found while writing `docs/use-cases.md`; the code is right, the docs follow it.

- [11][mid] `docs/design.md` puts metrics out of scope; `base/src/metrics.ts` makes them.
