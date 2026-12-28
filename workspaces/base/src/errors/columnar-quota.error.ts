import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A rate limit, a quota, a concurrency or slot limit, or a memory or bytes-scanned limit stopped
 * the statement; retrying later or with less may help (429, the user's decision of 2026-11-15:
 * throttling and quotas of a dependency are 429 in every leyyo package, never 504 or 503). The
 * connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} refused the statement: a limit was reached ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarQuotaError extends TooManyRequestsError {}
