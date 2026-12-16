import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} refused the credentials or a right ({{op}})',
})
export class ColumnarAuthenticationError extends BaseError {}
