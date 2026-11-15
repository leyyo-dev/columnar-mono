import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import {
  bigquery,
  COLUMNAR_BIGQUERY_CONFIG,
  ColumnarBigquery,
  ColumnarBigqueryConfig,
  type ColumnarBigqueryOptions,
} from '@leyyo/columnar-bigquery';

// Runs against the emulator when COLUMNAR_BIGQUERY_API_ENDPOINT is set (http://localhost:9050),
// with _PROJECT_ID and _DATASET (`leyyo` and `suite` when missing), or against BigQuery when
// COLUMNAR_BIGQUERY_PROJECT_ID and _DATASET are set without an endpoint (Application Default
// Credentials); skipped otherwise.
const env = testTool.envOf('COLUMNAR_BIGQUERY');
const emulator = env['apiEndpoint'];
const project = env['projectId'];
const dataset = env['dataset'];

const options: ColumnarBigqueryOptions | undefined =
  emulator !== undefined
    ? { projectId: project ?? 'leyyo', apiEndpoint: emulator, dataset: dataset ?? 'suite' }
    : project !== undefined && dataset !== undefined
      ? { projectId: project, dataset }
      : undefined;

describe.skipIf(options === undefined)('[2] BigQuery', () => {
  columnarSuite(2, {
    attach: (name) =>
      ColumnarBigquery.create(name)
        .configure(options ?? {})
        .attach(),
    dialect: {
      // The emulator ignores the default dataset of a job, so the statements name it.
      create: (t) => `CREATE TABLE ${options?.dataset ?? ''}.${t} (id INT64, name STRING)`,
      drop: (t) => `DROP TABLE ${options?.dataset ?? ''}.${t}`,
      insert: (t) => `INSERT INTO ${options?.dataset ?? ''}.${t} (id, name) VALUES (@id, @name)`,
      selectAll: (t) => `SELECT id, name FROM ${options?.dataset ?? ''}.${t} ORDER BY id`,
      params: (id, name) => ({ id: bigquery.BigQuery.int(id), name }),
      // The emulator does not tell the rows a DML statement changed; BigQuery does.
      countsAffected: emulator === undefined,
    },
    gaps:
      emulator === undefined
        ? {}
        : {
            '3.1': 'the emulator gives jobInternalError for every wrong statement',
            '3.2': 'the emulator gives jobInternalError for every wrong statement',
          },
  });
});

describe('[3.1] BigQuery without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  /** An error as the Google API client gives it. */
  const apiError = (code: number, reason?: string): Error =>
    Object.assign(new Error('failed'), {
      code,
      errors: reason === undefined ? [] : [{ reason, message: 'failed' }],
    });

  test('[3.1.1] maps the reasons of BigQuery, then the HTTP status', () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    const cases: [Error, abstract new (...args: never[]) => object][] = [
      [apiError(400, 'invalidQuery'), ColumnarQueryError],
      [apiError(404, 'notFound'), ColumnarQueryError],
      [apiError(403, 'accessDenied'), ColumnarAuthenticationError],
      [apiError(403, 'rateLimitExceeded'), ColumnarQuotaError],
      [apiError(403, 'quotaExceeded'), ColumnarQuotaError],
      [apiError(400, 'resourcesExceeded'), ColumnarQuotaError],
      [apiError(500, 'backendError'), ColumnarUnavailableError],
      [apiError(401), ColumnarAuthenticationError],
      [apiError(503), ColumnarUnavailableError],
      [apiError(409, 'somethingNew'), ColumnarDatabaseError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(db.mapError(error) instanceof cls, JSON.stringify(error));
    }
  });

  test('[3.1.2] rows the table refuses, sockets and missing credentials', () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    const partial = Object.assign(new Error('rows refused'), { name: 'PartialFailureError' });
    assert.ok(db.mapError(partial) instanceof ColumnarQueryError);
    const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    assert.ok(db.mapError(refused) instanceof ColumnarUnavailableError);
    assert.ok(
      db.mapError(new Error('Could not load the default credentials. Browse to ...')) instanceof
        ColumnarAuthenticationError,
    );
  });

  test('[3.1.3] a table name needs a dataset', async () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    Object.defineProperty(db, 'isConnected', { value: true });
    // Reach append without a client: the check comes before any request.
    const append = (
      db as unknown as { append: (n: unknown, t: string, r: unknown[]) => Promise<void> }
    ).append.bind(db);
    await assert.rejects(append({}, 'events', [{ id: 1 }]), DeveloperError);
    await assert.rejects(append({}, 'a.b.c.d', [{ id: 1 }]), DeveloperError);
  });

  test('[3.1.4] INT64 values come back as strings, also above 2^53', async () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    const schema = {
      fields: [
        { name: 'id', type: 'INT64' },
        { name: 'name', type: 'STRING' },
      ],
    };
    const raw = [{ f: [{ v: '9007199254740993' }, { v: 'a' }] }];
    const job = {
      getQueryResults: (options: Parameters<typeof bigquery.BigQuery.mergeSchemaWithRows_>[2]) =>
        Promise.resolve([bigquery.BigQuery.mergeSchemaWithRows_(schema, raw, options), null, {}]),
    };
    const native = { projectId: 'p', createQueryJob: () => Promise.resolve([job]) };
    const result = await (
      db as unknown as {
        run(n: unknown, sql: string): Promise<{ rows: unknown[] }>;
      }
    ).run(native, 'SELECT id, name FROM t');
    testMatch.same(result.rows, [{ id: '9007199254740993', name: 'a' }]);
    assert.equal(JSON.stringify(result.rows), '[{"id":"9007199254740993","name":"a"}]');
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[3.2.1] reads COLUMNAR_BIGQUERY_*, GOOGLE_CLOUD_PROJECT as an alias', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'from-google');
    vi.stubEnv('COLUMNAR_BIGQUERY_PROJECT_ID', undefined);
    vi.stubEnv('COLUMNAR_BIGQUERY_LOCATION', 'EU');
    vi.stubEnv('COLUMNAR_BIGQUERY_DATASET', 'sales');
    vi.stubEnv('COLUMNAR_BIGQUERY_API_ENDPOINT', undefined);
    vi.stubEnv('COLUMNAR_BIGQUERY_QUERY_TIMEOUT_MS', '60000');
    vi.stubEnv('COLUMNAR_BIGQUERY_DWH_PROJECT_ID', 'own');
    vi.stubEnv('COLUMNAR_BIGQUERY_DWH_API_ENDPOINT', 'http://localhost:9050');
    const main = ColumnarBigquery.create().configure(COLUMNAR_BIGQUERY_CONFIG).attach();
    const dwh = ColumnarBigquery.create('dwh').configure(COLUMNAR_BIGQUERY_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      projectId: 'from-google',
      location: 'EU',
      dataset: 'sales',
      queryTimeoutMs: 60000,
    });
    assert.equal(main.$leyyo.options().apiEndpoint, undefined);
    testMatch.like(dwh.$leyyo.options(), {
      projectId: 'own',
      apiEndpoint: 'http://localhost:9050',
    });
  });
});

describe('[3.3] sealed fields', () => {
  test('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarBigqueryConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['apiEndpoint', 'dataset', 'location', 'projectId']);
  });
});
