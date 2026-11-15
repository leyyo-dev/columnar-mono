import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Columnar database {{database}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.columnar.ColumnarAuthenticationError',
})
export class ColumnarAuthenticationError extends BaseError {}
