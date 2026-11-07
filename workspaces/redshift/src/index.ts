import './guard.ts';

export {
  RedshiftDatabase,
  RedshiftSetup,
  type RedshiftDataOptions,
  type RedshiftMode,
  type RedshiftNative,
  type RedshiftPool,
  type RedshiftPoolConfig,
  type RedshiftSetupOptions,
} from './redshift.ts';
// The only client of the Redshift Data API of the process; pg comes from @leyyo/sql-postgres.
export * as redshiftData from '@aws-sdk/client-redshift-data';
