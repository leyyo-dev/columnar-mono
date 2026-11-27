/**
 * The `@databricks/sql` library the connections use, for applications that need it (the client
 * options of `.native(...)`, its value types): `import { databricks } from
 * '@leyyo/columnar-databricks/sdk'`. Kept out of the main entry, so importing the driver loads no
 * library; the driver loads it when a connection opens.
 */
export * as databricks from '@databricks/sql';
