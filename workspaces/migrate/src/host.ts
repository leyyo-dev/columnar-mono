import { config, Injectable, OnBootstrap, tasks } from '@leyyo/core';
import { ColumnarHost } from '@leyyo/columnar';
import { migrateHooks } from '@leyyo/migrate';
import { columnarMigrate } from './area.ts';
import { ColumnarMigrateConfig, ColumnarSeedConfig } from './config.ts';

/** The longest timeout a Node.js timer takes: the hooks wait as long as the steps take. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Applies the migrations at bootstrap when `COLUMNAR_MIGRATE_ON_START` is on: after `ColumnarHost`
 * registered the connections, before the ready stage. A connection with steps opens here, on the
 * first call of its run (a connection opens on its first call otherwise); one without steps stays
 * as it is. With it off, it checks them
 * instead (`COLUMNAR_MIGRATE_SHOULD_CHECK`, on by default): a step the history has and the code
 * does not is a warning, so a pod of an older image says its schema is ahead of it. A run of
 * `leyyo run` skips both. Joins the application when the package is imported.
 */
@Injectable()
export class ColumnarMigrateHost {
  /**
   * Applies the pending migrations of every attached connection, when asked to; the connections
   * with steps open for it. Checks them against the history otherwise.
   * @throws {BaseError} the error of a connection that cannot open, or of a failing step, which
   * stops the start.
   */
  @OnBootstrap({ after: [ColumnarHost], timeoutMs: MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (tasks.isTask) {
      return;
    }
    const options = config.get(ColumnarMigrateConfig);
    if (options.onStart) {
      await columnarMigrate.migrate();
    } else if (options.shouldCheck) {
      await columnarMigrate.check();
    }
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `COLUMNAR_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before the
 * ready stage. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class ColumnarSeedHost {
  /**
   * Applies the pending seeds of every attached connection, when asked to; the connections with
   * steps open for it.
   */
  @OnBootstrap(migrateHooks.seedHook(() => ColumnarSeedHost, MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask && config.get(ColumnarSeedConfig).onStart) {
      await columnarMigrate.seed();
    }
  }
}
