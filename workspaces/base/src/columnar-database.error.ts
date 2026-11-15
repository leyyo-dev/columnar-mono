import { BaseError, ErrorDef } from '@leyyo/core';

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'Columnar database {{database}} failed ({{op}})',
  fqn: 'leyyo.columnar.ColumnarDatabaseError',
})
export class ColumnarDatabaseError extends BaseError {}
