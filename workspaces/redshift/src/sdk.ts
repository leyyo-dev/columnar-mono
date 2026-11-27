/**
 * The client of the Redshift Data API the connections use, for applications that need it (the
 * client config of `.native(...)`, its commands): `import { redshiftData } from
 * '@leyyo/columnar-redshift/sdk'`. Kept out of the main entry, so importing the driver loads no
 * library; the driver loads it when a connection of the Data API opens. `pg` of the cluster mode
 * comes from `@leyyo/sql-postgres/sdk`.
 */
export * as redshiftData from '@aws-sdk/client-redshift-data';
