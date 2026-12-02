import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, provider, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars } from '@leyyo/columnar';
import { COLUMNAR_PINOT_CONFIG, ColumnarPinot } from '@leyyo/columnar-pinot';
import { FakeProvider } from '../../druid/test/fake-provider.ts';

/** The answer of `SELECT 1`. */
const SELECT_ONE = { resultTable: { dataSchema: { columnNames: ['1'] }, rows: [[1]] } };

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

const OFF = { url: 'http://pinot.internal:8888', user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[columnar-t242] the HttpClient refuses http:// off loopback in production when the connection opens; insecure and PINOT_INSECURE_REASON let it through; loopback is untouched', async () => {
    load('production', {
      COLUMNAR_PINOT_URL: 'http://pinot.internal:8888',
      COLUMNAR_PINOT_INSECURE_REASON: 'mTLS by the mesh',
    });
    FakeProvider.create(SELECT_ONE).client({ timeoutMs: 1000 }).attach();
    const refused = ColumnarPinot.create('refused').configure(OFF).attach();
    assert.equal(await testTool.rejectionCodeOf(refused.connect()), 'leyyo.core.transport.refused');
    await ColumnarPinot.create().configure(COLUMNAR_PINOT_CONFIG).attach().connect();
    await ColumnarPinot.create('given')
      .configure({
        ...OFF,
        url: 'http://pinot-legacy.internal:8888',
        insecure: { reason: 'legacy server on a closed network' },
      })
      .attach()
      .connect();
    await ColumnarPinot.create('local')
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
