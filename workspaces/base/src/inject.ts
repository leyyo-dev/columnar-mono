import { builtin, connections, registry } from '@leyyo/core';
import type { ColumnarBase } from './base.ts';
import { columnars, type ColumnarBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectColumnar` was given. */
interface InjectColumnarOptions {
  readonly cls?: ColumnarBaseClass<ColumnarBase>;
  readonly name?: string;
}

const injectColumnarDef = builtin(FQN.of('InjectColumnar'), () =>
  registry.define<InjectColumnarOptions, 'accessor'>({
    fqn: FQN.of('InjectColumnar'),
    targets: ['accessor'],
    category: 'di',
    tags: ['columnar'],
    replace: ({ cls, name }) => ({
      get(this: object): ColumnarBase {
        const database = cls === undefined ? columnars.get(name) : columnars.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('columnar', database.name)?.use(this.constructor.name);
        return database;
      },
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
 * bootstrap does not matter: `@InjectColumnar('events') accessor db!: ColumnarBase`, typed with
 * `@InjectColumnar(ColumnarClickhouse, 'events') accessor ch!: ColumnarClickhouse`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectColumnar = injectColumnarDef.factory(
  <D extends ColumnarBase = ColumnarBase>(
    clsOrName?: ColumnarBaseClass<D> | string,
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
