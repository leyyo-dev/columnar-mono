import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} refused the credentials or a right ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarAuthenticationError extends BaseError {}
