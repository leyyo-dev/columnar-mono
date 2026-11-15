import { ErrorDef, TooManyRequestsError } from '@leyyo/core';

/**
 * A rate limit, a quota, a concurrency or slot limit, or a memory or bytes-scanned limit stopped
 * the statement; retrying later or with less may help (429, the user's decision of 2026-11-15:
 * throttling and quotas of a dependency are 429 in every leyyo package, never 504 or 503). The
 * connection stays up.
 */
@ErrorDef({
  message: 'Columnar database {{database}} refused the statement: a limit was reached ({{op}})',
  fqn: 'leyyo.columnar.ColumnarQuotaError',
})
export class ColumnarQuotaError extends TooManyRequestsError {}
