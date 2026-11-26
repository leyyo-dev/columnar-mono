import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef(FQN, {
  message: 'Columnar database {{database}} could not run the statement ({{op}})',
})
export class ColumnarQueryError extends BaseError {}
