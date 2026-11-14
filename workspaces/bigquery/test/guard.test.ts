import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/columnar-bigquery', () => import('@leyyo/columnar-bigquery'));
