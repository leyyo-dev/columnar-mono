import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarUnavailableError,
  columnars,
} from '@leyyo/columnar';
import { columnarSuite } from '@leyyo/columnar/testing';
import { BigqueryDatabase, bigquery, type BigqueryOptions } from '@leyyo/columnar-bigquery';

// Runs against the emulator when BIGQUERY_EMULATOR_URL is set (its project `leyyo`, dataset
// `suite`), or against BigQuery when BIGQUERY_PROJECT and BIGQUERY_DATASET are set (Application
// Default Credentials); skipped otherwise.
const emulator = process.env['BIGQUERY_EMULATOR_URL'];
const project = process.env['BIGQUERY_PROJECT'];
const dataset = process.env['BIGQUERY_DATASET'];

const options: BigqueryOptions | undefined =
  emulator !== undefined
    ? { projectId: 'leyyo', apiEndpoint: emulator, dataset: 'suite' }
    : project !== undefined && dataset !== undefined
      ? { projectId: project, dataset }
      : undefined;

describe.skipIf(options === undefined)('[2] BigQuery', () => {
  columnarSuite(2, {
    attach: (name) =>
      BigqueryDatabase.create(name)
        .bigquery(options ?? {})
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

  it('[3.1.1] maps the reasons of BigQuery, then the HTTP status', () => {
    const db = BigqueryDatabase.create().bigquery({}).attach();
    const cases: [Error, unknown][] = [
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
      expect(db.mapError(error), JSON.stringify(error)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] rows the table refuses, sockets and missing credentials', () => {
    const db = BigqueryDatabase.create().bigquery({}).attach();
    const partial = Object.assign(new Error('rows refused'), { name: 'PartialFailureError' });
    expect(db.mapError(partial)).toBeInstanceOf(ColumnarQueryError);
    const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    expect(db.mapError(refused)).toBeInstanceOf(ColumnarUnavailableError);
    expect(
      db.mapError(new Error('Could not load the default credentials. Browse to ...')),
    ).toBeInstanceOf(ColumnarAuthenticationError);
  });

  it('[3.1.3] a table name needs a dataset', async () => {
    const db = BigqueryDatabase.create().bigquery({}).attach();
    Object.defineProperty(db, 'isConnected', { value: true });
    // Reach append without a client: the check comes before any request.
    const append = (
      db as unknown as { append: (n: unknown, t: string, r: unknown[]) => Promise<void> }
    ).append.bind(db);
    await expect(append({}, 'events', [{ id: 1 }])).rejects.toThrow(DeveloperError);
    await expect(append({}, 'a.b.c.d', [{ id: 1 }])).rejects.toThrow(DeveloperError);
  });
});
