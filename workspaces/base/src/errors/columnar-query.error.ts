import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { COLUMNAR_INTERNAL_PARAMS } from './internal-params.ts';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef(FQN, {
  message: 'Columnar database {{connection}} could not run the statement ({{op}})',
  internalParams: COLUMNAR_INTERNAL_PARAMS,
})
export class ColumnarQueryError extends BaseError {}
