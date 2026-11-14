import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/columnar-clickhouse', () => import('@leyyo/columnar-clickhouse'));
