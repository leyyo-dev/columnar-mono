import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * Another statement changed the same data at the same time: a serialization failure, a concurrent
 * update of a table or a Delta conflict; retrying may help. The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} stopped the statement for a conflict ({{op}})',
})
export class ColumnarConflictError extends ConflictError {}
