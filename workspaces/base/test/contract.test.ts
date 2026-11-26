import { connections } from '@leyyo/core';
import {
  ColumnarHost,
  columnarMetrics,
  columnars,
  ColumnarUnavailableError,
  InjectColumnar,
} from '@leyyo/columnar';
import { dataSourceContractSuite } from '@leyyo/test/vitest';
import { FakeDatabase, fakeLibraryError } from './fake.ts';

dataSourceContractSuite(8, {
  area: 'columnar',
  tech: 'fake',
  pool: columnars,
  setup: (name) => FakeDatabase.create(name).configure({}),
  bare: (name) => FakeDatabase.create(name),
  host: () => new ColumnarHost(),
  operate: (db) => db.execute('SELECT 1'),
  unavailable: ColumnarUnavailableError,
  // Every connection of the suite comes from `setup`, so it is a FakeDatabase.
  failOpen: (db, isFailing) => {
    (db as FakeDatabase).failOpen = isFailing
      ? fakeLibraryError('unavailable', 'refused')
      : undefined;
  },
  drop: (db, isDropped) => {
    (db as FakeDatabase).isDropped = isDropped;
  },
  inject: (name) => InjectColumnar(name),
  infra: true,
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    columnarMetrics.$testReset();
  },
});
