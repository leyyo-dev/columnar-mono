import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarConflictError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar-testing';
import {
  COLUMNAR_BIGQUERY_CONFIG,
  ColumnarBigquery,
  ColumnarBigqueryConfig,
  type ColumnarBigqueryOptions,
} from '@leyyo/columnar-bigquery';
import { bigquery } from '@leyyo/columnar-bigquery/sdk';
import { gcpCredentials } from '@leyyo/cloud-gcp';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against the emulator when COLUMNAR_BIGQUERY_API_ENDPOINT is set
// (ly-bigquery-emulator: http://localhost:39050), with _PROJECT_ID and _DATASET (`leyyo` and
// `suite` when missing), or against BigQuery when COLUMNAR_BIGQUERY_PROJECT_ID and _DATASET are
// set without an endpoint (Application Default Credentials); skipped otherwise.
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

// What a run is recorded against: the emulator of the catalog, or BigQuery itself with an account.
const REAL_RUN =
  emulator !== undefined
    ? ({
        target: 'BigQuery emulator (ghcr.io/goccy/bigquery-emulator:latest)',
        kind: 'emulator',
      } as const)
    : ({ target: 'Google BigQuery', kind: 'account' } as const);

describe.skipIf(options === undefined)('BigQuery', () => {
  vitestKit.useRealRun({ package: '@leyyo/columnar-bigquery', ...REAL_RUN });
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
            ...Object.fromEntries(
              ['5.1', '5.2', '5.3', '5.4'].map((id) => [
                id,
                'the emulator gives no count of the rows a DML statement changed, so no write of a record can tell it wrote; its MERGE also takes only a table as the source',
              ]),
            ),
          },
  });
});

describe('BigQuery without a server', () => {
  afterEach(() => {
    columnars.$testReset();
  });

  /** An error as the Google API client gives it. */
  const apiError = (code: number, reason?: string): Error =>
    Object.assign(new Error('failed'), {
      code,
      errors: reason === undefined ? [] : [{ reason, message: 'failed' }],
    });

  test('[columnar-t78] maps the reasons of BigQuery, then the HTTP status', () => {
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

  test('[columnar-t79] rows the table refuses, sockets and missing credentials', () => {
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

  test('[columnar-t80] a table name needs a dataset', async () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    Object.defineProperty(db, 'isConnected', { value: true });
    // Reach append without a client: the check comes before any request.
    const append = (
      db as unknown as { append: (n: unknown, t: string, r: unknown[]) => Promise<void> }
    ).append.bind(db);
    await assert.rejects(append({}, 'events', [{ id: 1 }]), DeveloperError);
    await assert.rejects(append({}, 'a.b.c.d', [{ id: 1 }]), DeveloperError);
  });

  test('[columnar-t81] INT64 values come back as strings, also above 2^53', async () => {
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

  test('[columnar-t82] a statement stopped for a concurrent update is a conflict, before its reason', () => {
    const db = ColumnarBigquery.create().configure({}).attach();
    const serialize = Object.assign(
      new Error(
        'Could not serialize access to table leyyo:suite.leyyo_columnar_records due to concurrent update',
      ),
      { code: 400, errors: [{ reason: 'invalidQuery', message: 'Could not serialize access' }] },
    );
    assert.ok(db.mapError(serialize) instanceof ColumnarConflictError);
    const inner = Object.assign(new Error('failed'), {
      code: 400,
      errors: [
        {
          reason: 'invalidQuery',
          message: 'Transaction is aborted due to concurrent update against table t',
        },
      ],
    });
    assert.ok(db.mapError(inner) instanceof ColumnarConflictError);
  });

  test('[columnar-t83] records: a MERGE that is a mutating statement creates, UPDATE and DELETE compare the value; the count tells', async () => {
    const sent: { query: string; params?: unknown }[] = [];
    const counts = [undefined, '1', '0', '1', '0', undefined];
    vi.spyOn(bigquery.BigQuery.prototype, 'createQueryJob').mockImplementation(((query: {
      query: string;
      params?: unknown;
    }) => {
      sent.push({ query: query.query, params: query.params });
      const affected = sent.length === 1 ? undefined : counts.shift();
      const rows = query.query.startsWith('SELECT `value`') ? [{ value: 'pod-a' }] : [];
      return Promise.resolve([
        {
          getQueryResults: () =>
            Promise.resolve([
              rows,
              null,
              affected === undefined ? {} : { numDmlAffectedRows: affected },
            ]),
        },
      ]);
    }) as never);
    const db = ColumnarBigquery.create()
      .configure({ projectId: 'p', apiEndpoint: 'http://localhost:1', dataset: 'ops' })
      .attach();
    try {
      await db.connect();
      assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-a'), true);
      assert.equal(await db.setRecordIf('lease:migrate', undefined, 'pod-b'), false);
      assert.equal(await db.setRecordIf('lease:migrate', 'pod-a', 'pod-b'), true);
      assert.equal(await db.setRecordIf('lease:migrate', 'pod-a', undefined), false);
      assert.equal(await db.getRecord('lease:migrate'), 'pod-a');
      testMatch.same(
        sent.slice(1).map((i) => i.query.split(' ')[0]),
        ['CREATE', 'MERGE', 'MERGE', 'UPDATE', 'DELETE', 'SELECT'],
      );
      const merge = sent[2]?.query ?? '';
      assert.ok(merge.includes('MERGE `ops.leyyo_columnar_records`'), merge);
      assert.ok(merge.includes('THEN DELETE'), merge);
      assert.ok(merge.includes('WHEN NOT MATCHED THEN INSERT'), merge);
      testMatch.same(sent[2]?.params, { key: 'lease:migrate', next: 'pod-a' });
      testMatch.same(sent[4]?.params, { key: 'lease:migrate', expected: 'pod-a', next: 'pod-b' });
      testMatch.same(sent[5]?.params, { key: 'lease:migrate', expected: 'pod-a' });
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  });

  test('[columnar-t84] records need the default dataset of the connection', async () => {
    vi.spyOn(bigquery.BigQuery.prototype, 'createQueryJob').mockResolvedValue([
      { getQueryResults: () => Promise.resolve([[], null, {}]) },
    ] as never);
    const db = ColumnarBigquery.create()
      .configure({ projectId: 'p', apiEndpoint: 'http://localhost:1' })
      .attach();
    try {
      await db.connect();
      await assert.rejects(
        db.getRecord('lease:migrate'),
        testMatch.error({ code: 'leyyo.columnar.bigquery.records-dataset' }),
      );
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  });
});

describe('an endpoint that never answers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    columnars.$testReset();
  });

  const never = (): Promise<never> => new Promise<never>(() => undefined);

  /** An open connection whose next jobs are `job` (none: the call that makes the job hangs). */
  const open = async (
    queryTimeoutMs: number,
  ): Promise<{ db: ColumnarBigquery; create: ReturnType<typeof vi.fn> }> => {
    const create = vi
      .fn()
      .mockResolvedValue([{ getQueryResults: () => Promise.resolve([[], null, {}]) }]);
    vi.spyOn(bigquery.BigQuery.prototype, 'createQueryJob').mockImplementation(create as never);
    const db = ColumnarBigquery.create()
      .configure({
        projectId: 'p',
        apiEndpoint: 'http://localhost:1',
        dataset: 'ops',
        queryTimeoutMs,
      })
      .attach();
    await db.connect();
    vi.useFakeTimers();
    return { db, create };
  };

  /** What a call came to within ten seconds. */
  const outcomeOf = async (call: Promise<unknown>): Promise<unknown> => {
    let outcome: unknown = 'waiting';
    void call.then(
      () => {
        outcome = 'answered';
      },
      (e: unknown) => {
        outcome = e;
      },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    return outcome;
  };

  test('[columnar-t274] a statement whose rows never come fails with ColumnarTimeoutError after queryTimeoutMs and its margin, and its job is cancelled', async () => {
    const { db, create } = await open(2000);
    const cancel = vi.fn().mockResolvedValue([{}]);
    create.mockResolvedValue([{ getQueryResults: never, cancel }]);
    assert.ok((await outcomeOf(db.execute('SELECT 1'))) instanceof ColumnarTimeoutError);
    assert.equal(cancel.mock.calls.length, 1);
  });

  test('[columnar-t275] a job made after its caller gave up is cancelled; an insert that gets no answer fails too', async () => {
    const { db, create } = await open(2000);
    const cancel = vi.fn().mockResolvedValue([{}]);
    const made = Promise.withResolvers<unknown>();
    create.mockReturnValue(made.promise);
    assert.ok((await outcomeOf(db.execute('SELECT 1'))) instanceof ColumnarTimeoutError);
    assert.equal(cancel.mock.calls.length, 0);
    made.resolve([{ getQueryResults: never, cancel }]);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(cancel.mock.calls.length, 1);
    vi.spyOn(bigquery.Table.prototype, 'insert').mockImplementation(never as never);
    assert.ok((await outcomeOf(db.insert('events', [{ id: 1 }]))) instanceof ColumnarTimeoutError);
  });

  test('[columnar-t276] queryTimeoutMs 0 leaves the client without a limit', async () => {
    const { db, create } = await open(0);
    create.mockResolvedValue([{ getQueryResults: never }]);
    assert.equal(await outcomeOf(db.execute('SELECT 1')), 'waiting');
  });
});

describe('config', () => {
  afterEach(() => {
    columnars.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[columnar-t85] reads COLUMNAR_BIGQUERY_*, GOOGLE_CLOUD_PROJECT as an alias', () => {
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

  test('[columnar-t86] the credential fields of @leyyo/cloud-gcp are read under COLUMNAR_BIGQUERY_*', () => {
    vi.stubEnv('COLUMNAR_BIGQUERY_CREDENTIALS_JSON', '{"type":"service_account"}');
    vi.stubEnv('COLUMNAR_BIGQUERY_IMPERSONATE_SERVICE_ACCOUNT', 'dwh@p.iam.gserviceaccount.com');
    const db = ColumnarBigquery.create().configure(COLUMNAR_BIGQUERY_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      credentialsJson: '{"type":"service_account"}',
      impersonateServiceAccount: 'dwh@p.iam.gserviceaccount.com',
    });
  });

  test('[columnar-t87] cloud-gcp logs in only with a source, and never over a login of .native(...)', async () => {
    const client = { name: 'auth-client' };
    const authOf = vi
      .spyOn(gcpCredentials, 'authOf')
      .mockResolvedValue({ getClient: () => Promise.resolve(client) } as never);
    vi.spyOn(bigquery.BigQuery.prototype, 'createQueryJob').mockResolvedValue([
      { getQueryResults: () => Promise.resolve([[], null, {}]) },
    ] as never);
    try {
      const plain = ColumnarBigquery.create('plain')
        .configure({ projectId: 'p', apiEndpoint: 'http://localhost:1' })
        .attach();
      await plain.connect();
      assert.equal(authOf.mock.calls.length, 0);
      const own = ColumnarBigquery.create('own')
        .configure({
          projectId: 'p',
          apiEndpoint: 'http://localhost:1',
          impersonateServiceAccount: 'a@p',
        })
        .attach();
      await own.connect();
      assert.equal(authOf.mock.calls.length, 1);
      // The library wraps the client it is given in a GoogleAuth of its own.
      const native = own.native as unknown as { authClient: { cachedCredential?: unknown } };
      assert.equal(native.authClient.cachedCredential, client);
      const withLogin = ColumnarBigquery.create('native')
        .configure({
          projectId: 'p',
          apiEndpoint: 'http://localhost:1',
          impersonateServiceAccount: 'a@p',
        })
        .native({ authClient: { name: 'own-client' } as never })
        .attach();
      await withLogin.connect();
      assert.equal(authOf.mock.calls.length, 1);
      await Promise.all([plain.close(), own.close(), withLogin.close()]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('sealed fields', () => {
  test('[columnar-t88] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(ColumnarBigqueryConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'apiEndpoint',
      'credentialsJson',
      'dataset',
      'impersonateServiceAccount',
      'insecure',
      'location',
      'projectId',
    ]);
  });
});
