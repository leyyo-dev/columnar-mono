import { builtin, registry } from '@leyyo/core';
import type { ColumnarDatabase } from './database.ts';
import { columnars, type ColumnarDatabaseClass } from './pool.ts';

/** What `@InjectColumnar` was given. */
interface InjectColumnarOptions {
  readonly cls?: ColumnarDatabaseClass<ColumnarDatabase>;
  readonly name?: string;
}

const injectColumnarDef = builtin('leyyo.columnar.InjectColumnar', () =>
  registry.define<InjectColumnarOptions>({
    fqn: 'leyyo.columnar.InjectColumnar',
    targets: ['accessor'],
    category: 'di',
    tags: ['columnar'],
    replace: ({ cls, name }) => ({
      get: (): ColumnarDatabase =>
        cls === undefined ? columnars.get(name) : columnars.get(cls, name),
    }),
  }),
);

/** The accessor decorator of `@InjectColumnar`. */
type ColumnarAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a columnar connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectColumnar('events') accessor db!: ColumnarDatabase`, typed with
 * `@InjectColumnar(ClickhouseDatabase, 'events') accessor ch!: ClickhouseDatabase`. Without a name it is
 * `default`; a missing connection, or one of another class, throws on access.
 */
export const InjectColumnar = injectColumnarDef.factory(
  <D extends ColumnarDatabase = ColumnarDatabase>(
    clsOrName?: ColumnarDatabaseClass<D> | string,
    name?: string,
  ): ColumnarAccessorDecorator<D> => {
    const options: InjectColumnarOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectColumnarDef.decorate(options) as unknown as ColumnarAccessorDecorator<D>;
  },
);
