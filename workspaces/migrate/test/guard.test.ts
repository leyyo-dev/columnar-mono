import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/columnar-migrate', () => import('@leyyo/columnar-migrate'));
