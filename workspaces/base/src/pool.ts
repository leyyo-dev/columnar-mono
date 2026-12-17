import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { ColumnarBase } from './base.ts';
import { columnarHooks, type ColumnarHook } from './hooks.ts';

/**
 * A class of columnar connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type ColumnarBaseClass<D extends ColumnarBase> = DataSourceClass<D>;

/**
 * The columnar connections of the process, by name (the pool of `@leyyo/core`): `get` throws `leyyo.columnar.not-found`, `leyyo.columnar.wrong-class`; `hook(...)` takes
 * a `ColumnarHook` or a transport. A read attaches the setups left without `.attach()` first.
 */
export type ColumnarPool = DataSourcePool<ColumnarBase, ColumnarHook>;

/** The columnar connections of the process: `columnars.get('reports')`. */
export const columnars: ColumnarPool = dataSourcePools.create<ColumnarBase, ColumnarHook>({
  hooks: columnarHooks,
  resetKey: 'leyyo.columnar.columnars',
  errors: {
    notFound: (name) =>
      new DeveloperError('leyyo.columnar.not-found', 'No columnar connection of this name', {
        name,
        hint: 'columnars.get(...) finds only the connections of the setups created in the process; the default name is main.',
        fix: `Create the setup before reading it, e.g. ColumnarClickhouse.named('${name}').configure(...), or ask for the name of a setup that exists.\nUse columnars.find('${name}') when the connection is optional.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.columnar.wrong-class',
        'The columnar connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'columnars.get(Class, name) checks that the connection of the name is of that class (or a subclass).',
          fix: `Ask for the class the "${name}" connection was created with, columnars.get(${found.constructor.name}, '${name}'), or for the name of a ${expected} connection.\nUse columnars.get('${name}') when the base API is enough.`,
        },
      ),
    duplicateName: (database) =>
      new DeveloperError(
        'leyyo.columnar.duplicate-name',
        'A columnar connection of this name is already attached',
        {
          name: database.name,
          hint: 'A connection name is unique in the process; columnars.get(name) and @InjectColumnar(name) find one connection by it.',
          fix: `Give each setup its own name, e.g. ColumnarClickhouse.named('${database.name}') once and ColumnarClickhouse.named('other-name') for the second connection.`,
        },
      ),
  },
});
