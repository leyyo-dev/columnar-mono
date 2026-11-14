import { BaseError, ErrorDef, GatewayTimeoutError, ServiceUnavailableError } from '@leyyo/core';

/**
 * The database could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'Columnar database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.columnar.ColumnarUnavailableError',
})
export class ColumnarUnavailableError extends ServiceUnavailableError {}

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Columnar database {{database}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.columnar.ColumnarAuthenticationError',
})
export class ColumnarAuthenticationError extends BaseError {}

/**
 * One statement did not finish in time: it timed out or was cancelled for it; retrying later may
 * help (504). The connection stays up.
 */
@ErrorDef({
  message: 'Columnar database {{database}} did not finish the statement in time ({{op}})',
  fqn: 'leyyo.columnar.ColumnarTimeoutError',
})
export class ColumnarTimeoutError extends GatewayTimeoutError {}

/**
 * A rate limit, a quota, a concurrency or slot limit, or a memory or bytes-scanned limit stopped
 * the statement; retrying later or with less may help. A dependency of the service throttled it,
 * not its caller, so it is a 504 like a timeout, never a 429; the connection stays up.
 */
@ErrorDef({
  message: 'Columnar database {{database}} refused the statement: a limit was reached ({{op}})',
  fqn: 'leyyo.columnar.ColumnarQuotaError',
})
export class ColumnarQuotaError extends GatewayTimeoutError {}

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
  | typeof ColumnarTimeoutError
  | typeof ColumnarQuotaError
  | typeof ColumnarQueryError
  | typeof ColumnarDatabaseError;
