import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars } from '@leyyo/columnar';
import type * as RedshiftData from '@aws-sdk/client-redshift-data';

/** Whether pg and the Data API client were loaded. */
const library = vi.hoisted(() => ({ isPgLoaded: false, isDataApiLoaded: false }));

// The real pg, telling when it is loaded.
vi.mock('@leyyo/sql-postgres/sdk', async (original) => {
  library.isPgLoaded = true;
  return await original();
});

// The real Data API client, telling when it is loaded; its statements finish at once.
vi.mock('@aws-sdk/client-redshift-data', async (original) => {
  library.isDataApiLoaded = true;
  const api = await original<typeof RedshiftData>();
  api.RedshiftDataClient.prototype.send = function (command: unknown): Promise<unknown> {
    return Promise.resolve(
      command instanceof api.DescribeStatementCommand
        ? { Status: 'FINISHED', HasResultSet: false }
        : { Id: 'id-1' },
    );
  } as never;
  return api;
});

afterEach(async () => {
  await Promise.allSettled(columnars.list().map((d) => d.close()));
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('Redshift connections that all use the Data API', () => {
  test('[columnar-t251] a process whose connections all use the Data API never loads pg', async () => {
    const { ColumnarRedshift } = await import('@leyyo/columnar-redshift');
    config.load({ sources: [testTool.source()] });
    const data = ColumnarRedshift.create('data')
      .configure({ mode: 'data-api', database: 'dev', workgroupName: 'wg', pollIntervalMs: 1 })
      .attach();
    const host = new ColumnarHost();
    await host.connect();
    try {
      assert.equal(library.isPgLoaded, false);
      assert.equal(library.isDataApiLoaded, false);
      await data.connect();
      assert.equal(data.isConnected, true);
      assert.equal(library.isDataApiLoaded, true);
      assert.equal(library.isPgLoaded, false);
    } finally {
      await host.close();
    }
  });
});
