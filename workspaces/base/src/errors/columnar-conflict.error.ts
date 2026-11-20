import { ConflictError, ErrorDef } from '@leyyo/core';

/**
 * Another statement changed the same data at the same time: a serialization failure, a concurrent
 * update of a table or a Delta conflict; retrying may help. The connection stays up.
 */
@ErrorDef({
  message: 'Columnar database {{database}} stopped the statement for a conflict ({{op}})',
  fqn: 'leyyo.columnar.ColumnarConflictError',
})
export class ColumnarConflictError extends ConflictError {}
