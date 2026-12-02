import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, provider, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars } from '@leyyo/columnar';
import { COLUMNAR_DRUID_CONFIG, ColumnarDruid } from '@leyyo/columnar-druid';
import { FakeProvider } from './fake-provider.ts';

/** The answer of `SELECT 1`. */
const SELECT_ONE = [{ EXPR$0: { type: 'LONG', sqlType: 'INTEGER' } }, { EXPR$0: 1 }];

afterEach(() => {
  columnars.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
  provider.$testClear('http-client');
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

const OFF = { url: 'http://druid.internal:8888', user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[columnar-t241] the HttpClient refuses http:// off loopback in production when the connection opens; insecure and DRUID_INSECURE_REASON let it through; loopback is untouched', async () => {
    load('production', {
      COLUMNAR_DRUID_URL: 'http://druid.internal:8888',
      COLUMNAR_DRUID_INSECURE_REASON: 'mTLS by the mesh',
    });
    FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const refused = ColumnarDruid.create('refused').configure(OFF).attach();
    assert.equal(await testTool.rejectionCodeOf(refused.connect()), 'leyyo.core.transport.refused');
    await ColumnarDruid.create().configure(COLUMNAR_DRUID_CONFIG).attach().connect();
    await ColumnarDruid.create('given')
      .configure({
        ...OFF,
        url: 'http://druid-legacy.internal:8888',
        insecure: { reason: 'legacy server on a closed network' },
      })
      .attach()
      .connect();
    await ColumnarDruid.create('local')
      .configure({ ...OFF, url: 'http://127.0.0.1:8888' })
      .attach()
      .connect();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'http', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'http', tls: 'none', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
  });
});
