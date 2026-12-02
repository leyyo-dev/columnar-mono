import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars } from '@leyyo/columnar';
import { COLUMNAR_BIGQUERY_CONFIG, ColumnarBigquery } from '@leyyo/columnar-bigquery';

afterEach(() => {
  columnars.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

describe('transport policy (common-1660)', () => {
  test("[columnar-t239] an http:// endpoint off loopback is refused at attach in production; Google's and the emulator on loopback go", () => {
    load('production');
    assert.equal(
      testTool.codeOf(() =>
        ColumnarBigquery.create()
          .configure({ projectId: 'p', apiEndpoint: 'http://bq-emulator:9050' })
          .attach(),
      ),
      'leyyo.core.transport.refused',
    );
    columnars.$testReset();
    ColumnarBigquery.create().configure({ projectId: 'p' }).attach();
    ColumnarBigquery.create('emulator')
      .configure({ projectId: 'p', apiEndpoint: 'http://localhost:9050' })
      .attach();
    ColumnarBigquery.create('regional')
      .configure({ projectId: 'p', apiEndpoint: 'https://bigquery.eu.rep.googleapis.com' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[columnar-t240] an exception with a reason is accepted in production, from the options or COLUMNAR_BIGQUERY_INSECURE_REASON', () => {
    load('production', {
      COLUMNAR_BIGQUERY_PROJECT_ID: 'p',
      COLUMNAR_BIGQUERY_API_ENDPOINT: 'http://bq-emulator:9050',
      COLUMNAR_BIGQUERY_INSECURE_REASON: 'emulator on a closed network',
    });
    const db = ColumnarBigquery.create().configure(COLUMNAR_BIGQUERY_CONFIG).attach();
    db.$leyyo.options();
    ColumnarBigquery.create('dwh')
      .configure({
        projectId: 'p',
        apiEndpoint: 'http://bq-emulator:9050',
        insecure: { reason: 'emulator in the test cluster' },
      })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'bigquery', name: 'main', tls: 'none', reason: 'emulator on a closed network' },
      { kind: 'bigquery', name: 'dwh', reason: 'emulator in the test cluster' },
    ]);
  });
});
