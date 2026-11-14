import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/columnar-snowflake', () => import('@leyyo/columnar-snowflake'));
