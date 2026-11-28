import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { strict as assert } from 'node:assert';
import { config, connections, packageAssets, tasks, type DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars, type ColumnarBase } from '@leyyo/columnar';
import { ColumnarClickhouse } from '@leyyo/columnar-clickhouse';
import { ColumnarDuckdb } from '@leyyo/columnar-duckdb';
import { MigrateLeaseLostError, MigrateLockTimeoutError } from '@leyyo/migrate';
import {
  COLUMNAR_MIGRATE_HISTORY_KEY,
  COLUMNAR_MIGRATE_LEASE_KEY,
  columnarMigrate,
  ColumnarMigrateHost,
  columnarMigrations,
  columnarSeeds,
} from '@leyyo/columnar-migrate';

/** An open DuckDB in memory: Velo's sales warehouse. */
async function warehouse(name?: string): Promise<ColumnarBase> {
  const db = ColumnarDuckdb.create(name).configure({ file: ':memory:' }).attach();
  await db.connect();
  return db;
}

/** A migration that notes it ran. */
function salesMigration(ran: string[], version = 1): void {
  columnarMigrations.define({
    connection: 'main',
    version,
    name: `sales-${String(version)}`,
    up: () => {
      ran.push(String(version));
      return Promise.resolve();
    },
  });
}

/**
 * Moves the fake clock on in small steps, letting DuckDB's calls finish between them: they end as
 * real I/O, not as timers, so one long jump would pass a lease's time while a renewal still runs.
 */
async function advance(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 500) {
    await vi.advanceTimersByTimeAsync(500);
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

beforeEach(() => {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(columnars.list().map((d) => d.close()));
  connections.$testReset();
  columnars.$testReset();
  columnarMigrations.$testReset();
  columnarSeeds.$testReset();
  config.$testReset();
});

describe('migrations of a columnar connection', () => {
  test('[columnar-t152] steps in code run once, by version, recorded in the history record', async () => {
    const db = await warehouse();
    const ran: string[] = [];
    salesMigration(ran, 2);
    salesMigration(ran, 1);
    const [report] = await columnarMigrate.migrate();
    assert.equal(report?.area, 'columnar');
    assert.equal(report.tech, 'duckdb');
    testMatch.same(ran, ['1', '2']);
    testMatch.same((await columnarMigrate.migrate())[0]?.applied, []);
    testMatch.same(ran, ['1', '2']);
    const history = JSON.parse(
      (await db.getRecord(COLUMNAR_MIGRATE_HISTORY_KEY)) ?? '{}',
    ) as Record<string, { name: string }>;
    testMatch.same(Object.keys(history).sort(), ['migration:1', 'migration:2']);
    assert.equal(history['migration:1']?.name, 'sales-1');
    assert.equal(await db.getRecord(COLUMNAR_MIGRATE_LEASE_KEY), undefined);
  });

  test('[columnar-t153] the lease of a process that died is taken once its time is up; a long wait fails', async () => {
    // setImmediate stays real, so `advance` can let DuckDB's I/O through.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    const db = await warehouse();
    await db.setRecordIf(
      COLUMNAR_MIGRATE_LEASE_KEY,
      undefined,
      `dead-pod|${String(Date.now() + 90_000)}`,
    );
    const ran: string[] = [];
    salesMigration(ran);
    const run = columnarMigrate.migrate();
    await advance(91_000);
    await run;
    testMatch.same(ran, ['1']);
    await db.setRecordIf(
      COLUMNAR_MIGRATE_LEASE_KEY,
      undefined,
      `busy-pod|${String(Date.now() + 600_000)}`,
    );
    salesMigration(ran, 2);
    const waiting = testTool.rejectionOf(columnarMigrate.migrate());
    await advance(301_000);
    assert.ok((await waiting) instanceof MigrateLockTimeoutError);
  });

  test('[columnar-t154] seeds of DEPLOY_ENV on the connections named, and the tasks of the area', async () => {
    await warehouse();
    await warehouse('reports');
    const seeded: string[] = [];
    columnarSeeds.define({
      connection: 'reports',
      environments: ['test'],
      version: 1,
      name: 'demo-sales',
      run: (db) => {
        seeded.push(db.name);
        return Promise.resolve();
      },
    });
    const reports = await columnarMigrate.seed(['--duckdb', 'reports']);
    assert.equal(reports.length, 1);
    testMatch.same(seeded, ['reports']);
    assert.ok(tasks.find('columnar.migrate') !== undefined);
    assert.ok(tasks.find('columnar.seed') !== undefined);
  });
});

describe('SQL files', () => {
  test('[columnar-t155] files and steps in code run by version, statement by statement; a changed file stops the run', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'leyyo-columnar-migrate-'));
    packageAssets.useAppDir(appDir);
    const write = (path: string, text: string): void => {
      const full = join(appDir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    };
    try {
      const db = await warehouse();
      const v1 = [
        '-- the daily sales of Velo; one row per shop and day',
        'CREATE TABLE IF NOT EXISTS daily_sales (shop VARCHAR, day DATE, total DECIMAL(12, 2));',
        "INSERT INTO daily_sales VALUES ('kadikoy; moda', DATE '2026-11-01', 1250.00);",
        '',
      ].join('\n');
      write('migrations/duckdb/main/V001__daily-sales.sql', v1);
      columnarMigrations.define({
        connection: 'main',
        version: 2,
        name: 'second-shop',
        up: async (d) => {
          await d.execute("INSERT INTO daily_sales VALUES ('besiktas', DATE '2026-11-01', 840.50)");
        },
      });
      write(
        'seeds/duckdb/main/test/S001__demo-day.sql',
        "INSERT INTO daily_sales VALUES ('demo', DATE '2026-11-02', 1.00);\n",
      );
      const [report] = await columnarMigrate.migrate(['--duckdb']);
      testMatch.same(
        report?.applied.map((a) => a.name),
        ['daily-sales', 'second-shop'],
      );
      await columnarMigrate.seed();
      const { rows } = await db.execute<{ shop: string }>(
        'SELECT shop FROM daily_sales ORDER BY shop',
      );
      testMatch.same(
        rows.map((r) => r.shop),
        ['besiktas', 'demo', 'kadikoy; moda'],
      );
      write('migrations/duckdb/main/V001__daily-sales.sql', `${v1}-- changed\n`);
      const error = await testTool.rejectionOf(columnarMigrate.migrate());
      assert.equal((error as DeveloperError).code, 'leyyo.migrate.changed-checksum');
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  });
});

// The server test runs when COLUMNAR_CLICKHOUSE_URL is set (ly-clickhouse, http://localhost:38123).
const clickhouse = testTool.envOf('COLUMNAR_CLICKHOUSE');

describe.skipIf(clickhouse['url'] === undefined)('ClickHouse', () => {
  test('[columnar-t156] a SQL file and a step in code run once under the lease record; the history is a record', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'leyyo-columnar-migrate-'));
    packageAssets.useAppDir(appDir);
    const suffix = `${String(process.pid)}_${String(Date.now())}`;
    const name = `m${suffix.replace('_', '-')}`;
    const table = `daily_sales_${suffix}`;
    const db = ColumnarClickhouse.create(name)
      .configure({ ...clickhouse, url: clickhouse['url'] ?? '' })
      .attach();
    await db.connect();
    try {
      const file = join(appDir, `migrations/clickhouse/${name}/V001__daily-sales.sql`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `CREATE TABLE IF NOT EXISTS ${table} (shop String, day Date, total Decimal(12, 2)) ENGINE = MergeTree ORDER BY (shop, day);\nINSERT INTO ${table} VALUES ('kadikoy; moda', '2026-11-01', 1250.00);\n`,
      );
      columnarMigrations.define({
        connection: name,
        version: 2,
        name: 'second-shop',
        up: async (d) => {
          await d.execute(`INSERT INTO ${table} VALUES ('besiktas', '2026-11-01', 840.50)`);
        },
      });
      const runs = await Promise.all([
        columnarMigrate.migrate(['--clickhouse', name]),
        columnarMigrate.migrate(['--clickhouse', name]),
      ]);
      testMatch.same(runs.flatMap((r) => r[0]?.applied.map((a) => a.name) ?? []).sort(), [
        'daily-sales',
        'second-shop',
      ]);
      const { rows } = await db.execute<{ n: string }>(`SELECT count() AS n FROM ${table}`);
      assert.equal(Number(rows[0]?.n), 2);
      assert.equal(await db.getRecord(COLUMNAR_MIGRATE_LEASE_KEY), undefined);
    } finally {
      await db.execute(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      for (const key of [COLUMNAR_MIGRATE_HISTORY_KEY, COLUMNAR_MIGRATE_LEASE_KEY]) {
        const value = await db.getRecord(key).catch(() => undefined);
        if (value !== undefined) {
          await db.setRecordIf(key, value, undefined).catch(() => false);
        }
      }
      rmSync(appDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('a history written by another runner', () => {
  test('[columnar-t221] a lost compare of the history stops the run; nothing is taken as recorded', async () => {
    const db = await warehouse();
    const ran: string[] = [];
    salesMigration(ran, 1);
    salesMigration(ran, 2);
    const other = JSON.stringify({
      'migration:1': {
        name: 'other',
        checksum: null,
        appliedAt: '2026-11-26T00:00:00.000Z',
        durationMs: 1,
      },
    });
    const write = db.setRecordIf.bind(db);
    vi.spyOn(db, 'setRecordIf').mockImplementation(async (key, expected, value) => {
      if (key === COLUMNAR_MIGRATE_HISTORY_KEY && value !== other) {
        // Another runner records the step between this run's read and its write.
        await write(key, expected, other);
      }
      return write(key, expected, value);
    });
    const failure = await testTool.rejectionOf(columnarMigrate.migrate());
    assert.ok(failure instanceof MigrateLeaseLostError);
    // The next step never ran, and the other runner's history stands as it wrote it.
    testMatch.same(ran, ['1']);
    assert.equal(await db.getRecord(COLUMNAR_MIGRATE_HISTORY_KEY), other);
  });
});

describe('the migrations at start', () => {
  test('[columnar-t226] COLUMNAR_MIGRATE_ON_START opens the connections with steps; one without steps, or a start without it, leaves them idle', async () => {
    const ran: string[] = [];
    salesMigration(ran);
    config.$testReset();
    config.load({
      sources: [testTool.source({ DEPLOY_ENV: 'test', COLUMNAR_MIGRATE_ON_START: 'true' }, 'env')],
    });
    const main = ColumnarDuckdb.create().configure({ file: ':memory:', eager: false }).attach();
    const other = ColumnarDuckdb.create('other')
      .configure({ file: ':memory:', eager: false })
      .attach();
    await new ColumnarHost().connect();
    assert.equal(main.isConnected, false);
    await new ColumnarMigrateHost().migrate();
    assert.equal(main.isConnected, true);
    assert.equal(other.isConnected, false);
    assert.equal(connections.find('columnar', 'other')?.isIdle, true);
    testMatch.same(ran, ['1']);
    await main.close();
    connections.$testReset();
    columnars.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const idle = ColumnarDuckdb.create().configure({ file: ':memory:', eager: false }).attach();
    await new ColumnarHost().connect();
    await new ColumnarMigrateHost().migrate();
    assert.equal(idle.isConnected, false);
    testMatch.same(ran, ['1']);
  });
});
