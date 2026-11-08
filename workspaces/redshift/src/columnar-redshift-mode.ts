// samet-define:literal
const ITEMS = ['cluster', 'data-api'] as const;
/**
 * How a Redshift connection talks to the database: the PostgreSQL protocol to a cluster or a
 * workgroup, or the Redshift Data API.
 */
export type ColumnarRedshiftMode = (typeof ITEMS)[number];
/** The ways a Redshift connection talks to the database. */
export const ColumnarRedshiftModeItems: readonly [ColumnarRedshiftMode, ...ColumnarRedshiftMode[]] =
  ITEMS;
