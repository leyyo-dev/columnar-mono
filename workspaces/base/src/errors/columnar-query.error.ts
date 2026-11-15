import { BaseError, ErrorDef } from '@leyyo/core';

/** The statement is wrong: its syntax, an unknown table or column, wrong types. */
@ErrorDef({
  message: 'Columnar database {{database}} could not run the statement ({{op}})',
  fqn: 'leyyo.columnar.ColumnarQueryError',
})
export class ColumnarQueryError extends BaseError {}
