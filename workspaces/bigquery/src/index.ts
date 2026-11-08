import './guard.ts';

export {
  ColumnarBigquery,
  ColumnarBigquerySetup,
  type ColumnarBigqueryNative,
} from './bigquery.ts';
export {
  COLUMNAR_BIGQUERY_CONFIG,
  ColumnarBigqueryConfig,
  type ColumnarBigqueryOptions,
} from './config/bigquery.config.ts';
// The only BigQuery client of the process; applications import it from here.
export * as bigquery from '@google-cloud/bigquery';
