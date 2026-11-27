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
  // The contract opens every connection at bootstrap: eager, as before connections opened on their
  // first call (broker-308); the lazy open is covered by columnar-t223 and the tests after it.
  setup: (name) => FakeDatabase.create(name).configure({ eager: true }),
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
