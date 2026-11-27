/**
 * The snowflake-sdk the connections use, for applications that need it (the connection options of
 * `.native(...)`, its value types): `import { snowflake } from '@leyyo/columnar-snowflake/sdk'`.
 * Kept out of the main entry, so importing the driver loads no library; the driver loads it when a
 * connection opens.
 */
export { default as snowflake } from 'snowflake-sdk';
