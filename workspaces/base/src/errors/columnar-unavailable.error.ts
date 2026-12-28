import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503).
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} is unavailable ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarUnavailableError extends ServiceUnavailableError {}
