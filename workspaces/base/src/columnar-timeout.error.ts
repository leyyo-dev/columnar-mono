import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/**
 * One statement did not finish in time: it timed out or was cancelled for it; retrying later may
 * help (504). The connection stays up.
 */
@ErrorDef({
  message: 'Columnar database {{database}} did not finish the statement in time ({{op}})',
  fqn: 'leyyo.columnar.ColumnarTimeoutError',
})
export class ColumnarTimeoutError extends GatewayTimeoutError {}
