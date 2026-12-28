import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `ColumnarMigrateConfig`. */
export const COLUMNAR_MIGRATE_CONFIG = FQN.of('ColumnarMigrateConfig');

/** The FQN of `ColumnarSeedConfig`. */
export const COLUMNAR_SEED_CONFIG = FQN.of('ColumnarSeedConfig');

/** Whether the migrations of the columnar databases run at start, `COLUMNAR_MIGRATE_*`. */
@Config(COLUMNAR_MIGRATE_CONFIG, { prefix: 'COLUMNAR_MIGRATE' })
export class ColumnarMigrateConfig {
  /**
   * `COLUMNAR_MIGRATE_ON_START` (`leyyo start --migrate`): applies the pending migrations of every
   * attached columnar connection at bootstrap, before anything serves; a connection with steps
   * opens for it, also one that would open on its first call.
   */
  @Field('boolean')
  onStart = false;

  /**
   * `COLUMNAR_MIGRATE_SHOULD_CHECK`: with `onStart` off, reads the history of every attached
   * connection that has migrations at bootstrap, without the lock, and warns of a step the history has
   * and the code does not (a pod of an older image on a newer schema). It opens such a connection at
   * start; turn it off where a connection must stay closed until its first call.
   */
  @Field('boolean')
  shouldCheck = true;
}

/** Whether the seeds of the columnar databases run at start, `COLUMNAR_SEED_*`. */
@Config(COLUMNAR_SEED_CONFIG, { prefix: 'COLUMNAR_SEED' })
export class ColumnarSeedConfig {
  /**
   * `COLUMNAR_SEED_ON_START` (`leyyo start --seed`): applies the pending seeds of `DEPLOY_ENV` on
   * every attached columnar connection at the end of bootstrap, after the migrations, before anything
   * serves; a connection with steps opens for it, also one that would open on its first call.
   */
  @Field('boolean')
  onStart = false;
}
