import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/** Any other failure of the database or its library. */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} failed ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarDatabaseError extends BaseError {}
