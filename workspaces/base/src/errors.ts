import { BaseError, ErrorDef, ServiceUnavailableError, TooManyRequestsError } from '@leyyo/core';

/**
 * The database could not be reached, the connection broke or the statement timed out; retrying
 * later may help.
 */
@ErrorDef({
  message: 'Columnar database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.columnar.ColumnarUnavailableError',
})
export class ColumnarUnavailableError extends ServiceUnavailableError {}

/** The database refused the credentials, or they have no right to what was asked. */
@ErrorDef({
  message: 'Columnar database {{database}} refused the credentials ({{op}})',
  fqn: 'leyyo.columnar.ColumnarAuthenticationError',
})
export class ColumnarAuthenticationError extends ServiceUnavailableError {}

/**
 * A rate limit, a quota, a concurrency or slot limit, or a memory or bytes-scanned limit stopped
 * the statement; retrying later or with less may help.
 */
@ErrorDef({
  message: 'Columnar database {{database}} refused the statement: a limit was reached ({{op}})',
  fqn: 'leyyo.columnar.ColumnarQuotaError',
})
export class ColumnarQuotaError extends TooManyRequestsError {}

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef({
  message: 'Columnar database {{database}} could not run the statement ({{op}})',
  fqn: 'leyyo.columnar.ColumnarQueryError',
})
export class ColumnarQueryError extends BaseError {}

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'Columnar database {{database}} failed ({{op}})',
  fqn: 'leyyo.columnar.ColumnarDatabaseError',
})
export class ColumnarDatabaseError extends BaseError {}

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type ColumnarErrorClass =
  | typeof ColumnarUnavailableError
  | typeof ColumnarAuthenticationError
  | typeof ColumnarQuotaError
  | typeof ColumnarQueryError
  | typeof ColumnarDatabaseError;
