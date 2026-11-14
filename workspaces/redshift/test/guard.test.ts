import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/columnar-redshift', () => import('@leyyo/columnar-redshift'));
