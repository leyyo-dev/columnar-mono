import './guard.ts';

export {
  BigqueryDatabase,
  BigquerySetup,
  type BigqueryOptions,
  type BigquerySetupOptions,
} from './bigquery.ts';
// The only BigQuery client of the process; applications import it from here.
export * as bigquery from '@google-cloud/bigquery';
