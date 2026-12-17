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
  // The contract opens every connection at bootstrap: eager; `lazy` tests the open on the first
  // call (dsr.3.8), columnar-t224 what is the area's own.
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
  lazy: {
    setup: (name) => FakeDatabase.create(name).configure({}),
    native: (db) => db.native,
    hold: (db) => {
      let release = (): void => undefined;
      (db as FakeDatabase).openGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
      };
    },
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    columnarMetrics.$testReset();
  },
});
