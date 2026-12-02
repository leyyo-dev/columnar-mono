import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Agent } from 'node:https';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars } from '@leyyo/columnar';
import { COLUMNAR_CLICKHOUSE_CONFIG, ColumnarClickhouse } from '@leyyo/columnar-clickhouse';

afterEach(() => {
  columnars.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

const OFF = { url: 'http://ch.internal:8123', user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[columnar-t233] off loopback http:// or unverified TLS is refused at attach in production; verified https goes', () => {
    load('production');
    for (const [options, native] of [
      [OFF, {}],
      [
        { ...OFF, url: 'https://ch.internal:8443' },
        { http_agent: new Agent({ rejectUnauthorized: false }) },
      ],
    ] as const) {
      assert.equal(
        testTool.codeOf(() =>
          ColumnarClickhouse.create().configure(options).native(native).attach(),
        ),
        'leyyo.core.transport.refused',
      );
      columnars.$testReset();
    }
    ColumnarClickhouse.create()
      .configure({ ...OFF, url: 'https://ch.internal:8443' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[columnar-t234] an exception with a reason is accepted in production, from the options or COLUMNAR_CLICKHOUSE_INSECURE_REASON', () => {
    load('production', {
      COLUMNAR_CLICKHOUSE_URL: 'http://ch.internal:8123',
      COLUMNAR_CLICKHOUSE_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = ColumnarClickhouse.create().configure(COLUMNAR_CLICKHOUSE_CONFIG).attach();
    db.$leyyo.options();
    ColumnarClickhouse.create('events')
      .configure({ ...OFF, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'clickhouse', name: 'main', address: 'http://ch.internal:8123', tls: 'none' },
      { kind: 'clickhouse', name: 'events', hasCredentials: true },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        ColumnarClickhouse.create('blank')
          .configure({ ...OFF, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[columnar-t235] http:// on loopback is untouched, also in production', () => {
    load('production');
    for (const [index, url] of [
      'http://localhost:8123',
      'http://127.0.0.1:8123',
      'http://[::1]:8123',
    ].entries()) {
      ColumnarClickhouse.create(`local${String(index)}`)
        .configure({ ...OFF, url })
        .attach();
    }
    testMatch.same(transportPolicy.exceptions(), []);
  });
});
