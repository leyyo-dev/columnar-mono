import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { columnars } from '@leyyo/columnar';
import {
  COLUMNAR_REDSHIFT_CONFIG,
  ColumnarRedshift,
  type RedshiftPoolConfig,
} from '@leyyo/columnar-redshift';

afterEach(() => {
  columnars.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

/** The pool config of a connection, a private member. */
function poolOf(db: ColumnarRedshift): RedshiftPoolConfig {
  return (db as unknown as { _poolConfig(): RedshiftPoolConfig })._poolConfig();
}

const OFF = { host: 'rs.internal', database: 'dev', user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[columnar-t236] off loopback ssl: false, unverified TLS or an http:// Data API endpoint is refused at attach in production; the default goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { pool: { ssl: { rejectUnauthorized: false } } }],
      [{ ...OFF, ssl: true }, { pool: { ssl: { rejectUnauthorized: false } } }],
      [
        {
          mode: 'data-api',
          database: 'dev',
          workgroupName: 'wg',
          endpoint: 'http://redshift.internal:4566',
        },
        {},
      ],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => ColumnarRedshift.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      columnars.$testReset();
    }
    ColumnarRedshift.create().configure(OFF).attach();
    ColumnarRedshift.create('ca')
      .configure(OFF)
      .native({ pool: { ssl: { ca: 'a private CA' } } })
      .attach();
    ColumnarRedshift.create('data')
      .configure({ mode: 'data-api', database: 'dev', workgroupName: 'wg' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[columnar-t237] an exception with a reason is accepted in production, from the options or COLUMNAR_REDSHIFT_INSECURE_REASON', () => {
    load('production', {
      COLUMNAR_REDSHIFT_HOST: 'rs.internal',
      COLUMNAR_REDSHIFT_DATABASE: 'dev',
      COLUMNAR_REDSHIFT_SSL: 'false',
      COLUMNAR_REDSHIFT_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = ColumnarRedshift.create().configure(COLUMNAR_REDSHIFT_CONFIG).attach();
    db.$leyyo.options();
    ColumnarRedshift.create('orders')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'redshift', name: 'main', address: 'rs.internal:5439', tls: 'none' },
      { kind: 'redshift', name: 'orders', hasCredentials: true },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        ColumnarRedshift.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[columnar-t238] without ssl, pg gets verified TLS off loopback and no TLS setting on loopback', () => {
    load('production');
    const off = ColumnarRedshift.create().configure(OFF).attach();
    assert.equal(poolOf(off).ssl, true);
    const local = ColumnarRedshift.create('local')
      .configure({ ...OFF, host: '127.0.0.1', ssl: false })
      .attach();
    assert.equal(poolOf(local).ssl, false);
    const plain = ColumnarRedshift.create('plain')
      .configure({ ...OFF, host: 'localhost' })
      .attach();
    assert.equal('ssl' in poolOf(plain), false);
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[columnar-t254] a connectionString given to pool of .native(...) anyway never reaches pg, so sslmode=disable cannot pass as verified TLS (columnar-252)', () => {
    load('production');
    const db = ColumnarRedshift.create()
      .configure(OFF)
      .native({
        pool: { connectionString: 'postgres://app@rs.internal:5439/dev?sslmode=disable' },
      } as never)
      .attach();
    const pool = poolOf(db);
    assert.equal('connectionString' in pool, false);
    assert.equal(pool.host, 'rs.internal');
    assert.equal(pool.ssl, true);
  });
});
