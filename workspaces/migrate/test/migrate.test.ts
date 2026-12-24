import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import {
  config,
  OnReady,
  Injectable,
  logger,
  connections,
  developerWarnings,
  Logger,
  packageAssets,
  tasks,
  type DeveloperError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars, type ColumnarBase } from '@leyyo/columnar';
import { ColumnarClickhouse } from '@leyyo/columnar-clickhouse';
import { ColumnarDuckdb } from '@leyyo/columnar-duckdb';
import { locks } from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';
import { MigrateLeaseLostError } from '@leyyo/migrate';
import {
  COLUMNAR_MIGRATE_HISTORY_KEY,
  columnarMigrate,
  ColumnarMigrateHost,
  ColumnarMigrateTarget,
  ColumnarSeedHost,
  columnarMigrations,
  columnarSeeds,
} from '@leyyo/columnar-migrate';
import { vitestKit } from '@leyyo/test/vitest';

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

beforeEach(() => {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
  locks.attachMemory();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(columnars.list().map((d) => d.close()));
  connections.$testReset();
  columnars.$testReset();
  columnarMigrations.$testReset();
  columnarSeeds.$testReset();
  config.$testReset();
  locks.$testReset();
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
    // The lock is freed after the run.
    assert.notEqual(await locks.tryAcquire('migrate:duckdb/main'), undefined);
  });

  test('[columnar-t232] the run holds migrate:<tech>/<name> of the lock store: it waits for another pod, and takes the lock of a dead one once its lease ends', async () => {
    locks.$testReset();
    const clock = fakeLockClock(1_000_000);
    locks.attachMemory('main', { clock });
    await warehouse();
    // A pod that died while it held the lock: its lease is never renewed.
    assert.notEqual(await locks.tryAcquire('migrate:duckdb/main', { leaseMs: 90_000 }), undefined);
    const ran: string[] = [];
    salesMigration(ran);
    const run = columnarMigrate.migrate();
    await sleep(100);
    testMatch.same(ran, []);
    clock.advance(90_001);
    await run;
    testMatch.same(ran, ['1']);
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
  vitestKit.useRealRun({
    package: '@leyyo/columnar-migrate',
    target: 'ClickHouse 25.8 (clickhouse/clickhouse-server:25.8)',
    kind: 'container',
  });
  test('[columnar-t156] a SQL file and a step in code run once under the lock; the history is a record', async () => {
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
      // The check reads a missing history as empty, without the lock.
      testMatch.same(await new ColumnarMigrateTarget(db).applied(), []);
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
      testMatch.same((await new ColumnarMigrateTarget(db).applied()).map((r) => r.name).sort(), [
        'daily-sales',
        'second-shop',
      ]);
    } finally {
      await db.execute(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      const history = await db.getRecord(COLUMNAR_MIGRATE_HISTORY_KEY).catch(() => undefined);
      if (history !== undefined) {
        await db.setRecordIf(COLUMNAR_MIGRATE_HISTORY_KEY, history, undefined).catch(() => false);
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
  test('[columnar-t256] without COLUMNAR_MIGRATE_ON_START the host reads the history without the lock and warns of steps the code lacks; a missing history stays missing', async () => {
    const db = await warehouse();
    const ran: string[] = [];
    salesMigration(ran);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      // No history yet: nothing to warn about, nothing applied, nothing written.
      await new ColumnarMigrateHost().migrate();
      testMatch.same(ran, []);
      assert.equal(warn.mock.calls.length, 0);
      testMatch.same(await new ColumnarMigrateTarget(db).applied(), []);
      assert.equal(await db.getRecord(COLUMNAR_MIGRATE_HISTORY_KEY), undefined);
      salesMigration(ran, 2);
      await columnarMigrate.migrate();
      // A pod of an older image knows step 1 only; another pod holds the lock, which the check
      // does not wait for.
      columnarMigrations.$testReset();
      salesMigration(ran);
      await locks.tryAcquire('migrate:duckdb/main', { leaseMs: 90_000 });
      await new ColumnarMigrateHost().migrate();
      assert.equal(warn.mock.calls[0]?.[0], 'The history has steps the code does not');
      testMatch.like(warn.mock.calls[0][1], {
        area: 'columnar',
        tech: 'duckdb',
        connection: 'main',
        versions: [2],
        latest: 1,
      });
      testMatch.same(
        (await columnarMigrate.check()).map((c) => [c.connection, c.unknown.map((r) => r.name)]),
        [['main', ['sales-2']]],
      );
      // Turned off, nothing is read.
      config.$testReset();
      config.load({
        sources: [
          testTool.source({ DEPLOY_ENV: 'test', COLUMNAR_MIGRATE_SHOULD_CHECK: 'false' }, 'env'),
        ],
      });
      warn.mockClear();
      await new ColumnarMigrateHost().migrate();
      assert.equal(warn.mock.calls.length, 0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('[columnar-t226] COLUMNAR_MIGRATE_ON_START opens the connections with steps; one without steps, or a start without it and without the check, leaves them idle', async () => {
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
    // Without it and without the check, which reads the history and so opens the connection,
    // they stay idle.
    config.load({
      sources: [
        testTool.source({ DEPLOY_ENV: 'test', COLUMNAR_MIGRATE_SHOULD_CHECK: 'false' }, 'env'),
      ],
    });
    const idle = ColumnarDuckdb.create().configure({ file: ':memory:', eager: false }).attach();
    await new ColumnarHost().connect();
    await new ColumnarMigrateHost().migrate();
    assert.equal(idle.isConnected, false);
    testMatch.same(ran, ['1']);
  });

  test('[columnar-t266] a connection attached while the application runs is warned of once (its steps did not run), opens on its first call and closes at shutdown', async () => {
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          {
            DEPLOY_ENV: 'test',
            COLUMNAR_MIGRATE_ON_START: 'true',
            COLUMNAR_SEED_ON_START: 'true',
          },
          'env',
        ),
      ],
    });
    ColumnarDuckdb.create().configure({ file: ':memory:', eager: false }).attach();
    developerWarnings.$testReset();
    const warn = vi.spyOn(developerWarnings, 'warn');
    const lifecycle = testTool.lifecycle([ColumnarSeedHost, ColumnarMigrateHost, ColumnarHost]);
    await lifecycle.start();
    const runtime = ColumnarDuckdb.create('runtime')
      .configure({ file: ':memory:', eager: false })
      .attach();
    try {
      const late = warn.mock.calls.filter((c) => c[0] === 'leyyo.columnar.migrate.late.source');
      assert.equal(late.length, 1);
      testMatch.like(late[0]?.[2], {
        connection: 'runtime',
        driver: 'duckdb',
        skipped: ['migrations', 'seeds'],
      });
      assert.match(
        String(late[0]?.[2]?.['fix']),
        /columnarMigrate\.migrate\(\['--duckdb', 'runtime'\]\)/,
      );
      // Nothing ran and nothing was opened for it; its first call opens it.
      assert.equal(runtime.isConnected, false);
      assert.equal(connections.find('columnar', 'runtime')?.isIdle, true);
      await runtime.ping();
      assert.equal(runtime.isConnected, true);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(runtime.isConnected, false);
    // Stopped: the host of the pool ended the watch, the observer with it.
    ColumnarDuckdb.create('after-stop').configure({ file: ':memory:', eager: false }).attach();
    assert.equal(
      warn.mock.calls.filter((c) => c[0] === 'leyyo.columnar.migrate.late.source').length,
      1,
    );
    warn.mockRestore();
    developerWarnings.$testReset();
  });

  test('[columnar-t267] the warning of a columnar connection attached after the steps is really logged by the core, under a key it takes, and the start goes on', async () => {
    @Injectable()
    class LateSetup {
      /** Attaches after the passes of the start, while it still goes on. */
      @OnReady()
      attach(): void {
        ColumnarDuckdb.create('late').configure({ file: ':memory:', eager: false }).attach();
      }
    }
    config.$testReset();
    config.load({
      sources: [testTool.source({ DEPLOY_ENV: 'test', COLUMNAR_MIGRATE_ON_START: 'true' }, 'env')],
    });
    ColumnarDuckdb.create().configure({ file: ':memory:', eager: false }).attach();
    developerWarnings.$testReset();
    const records = logger.$testCapture();
    const lines = (): typeof records =>
      records.filter((r) => r.message === 'developer warning' || r.level === 'error');
    const lifecycle = testTool.lifecycle([
      ColumnarSeedHost,
      LateSetup,
      ColumnarMigrateHost,
      ColumnarHost,
    ]);
    await lifecycle.start();
    try {
      // No spy: the core checked the key and wrote the line (a key it refuses comes out as an error).
      testMatch.like(lines(), [
        {
          level: 'warn',
          message: 'developer warning',
          error: { code: 'leyyo.columnar.migrate.late.source', params: { connection: 'late' } },
        },
      ]);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });
});
