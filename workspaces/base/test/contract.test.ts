import { connections } from '@leyyo/core';
import '@leyyo/app-infra';
import { health, metrics, MetricsService } from '@leyyo/app-infra';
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
  health,
  inject: (name) => InjectColumnar(name),
  metrics: {
    service: () => new MetricsService(),
    attach: (service) => {
      columnarMetrics.attach(service);
    },
    render: (service) => service.render(),
  },
  reset: () => {
    connections.$testReset();
    health.$testReset();
    columnarMetrics.$testReset();
    // The host attaches the metrics to the service of the process; a new attach needs it empty.
    metrics.registry.clear();
  },
});
