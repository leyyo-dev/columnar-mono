import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * One statement did not finish in time: it timed out or was cancelled for it; retrying later may
 * help (504). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} did not finish the statement in time ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarTimeoutError extends GatewayTimeoutError {}
