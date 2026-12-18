import {
  createStepBooks,
  migrateRunner,
  stepFiles,
  type MigrateArea,
  type MigrateCheck,
  type MigrateReport,
} from '@leyyo/migrate';
import { columnars, type ColumnarBase } from '@leyyo/columnar';
import { ColumnarMigrateTarget } from './migrate-target.ts';

/**
 * The databases whose steps may be SQL files (`.sql`); Druid and Pinot, which have no DDL over
 * their query API, take none.
 */
export const COLUMNAR_MIGRATE_FILE_TECHS: ReadonlySet<string> = new Set([
  'duckdb',
  'clickhouse',
  'bigquery',
  'snowflake',
  'redshift',
  'databricks',
]);

const books = createStepBooks<ColumnarBase>('columnar');

/**
 * The migrations of the columnar connections, written in code:
 * `columnarMigrations.define({ connection, version, name, up })`; they run with the files of the
 * connection, by version.
 */
export const columnarMigrations = books.migrations;

/**
 * The seeds of the columnar connections, written in code:
 * `columnarSeeds.define({ connection, environments, version, name, run })`.
 */
export const columnarSeeds = books.seeds;

/**
 * The columnar area of `@leyyo/migrate`: the attached connections of `@leyyo/columnar`, their
 * steps in code and their SQL files (`migrations/clickhouse/{connection}/V001__x.sql`), under the
 * lock of `migrateLock` per connection.
 */
export const columnarArea: MigrateArea<ColumnarBase, ColumnarBase> = {
  area: 'columnar',
  migrations: columnarMigrations,
  seeds: columnarSeeds,
  /** The attached columnar connections. */
  connections: () => columnars.list(),
  /** The target of a connection: its lock, its history and how a step runs. */
  target: (db) => new ColumnarMigrateTarget(db),
  /** The SQL files of a connection; none on Druid and Pinot. */
  files: (kind, db, environment) =>
    COLUMNAR_MIGRATE_FILE_TECHS.has(db.tech)
      ? stepFiles.read(
          kind,
          db.name,
          environment === undefined ? [db.tech, db.name] : [db.tech, db.name, environment],
          'sql',
        )
      : [],
};

/** Runs the migrations and the seeds of the attached columnar connections. */
export interface ColumnarMigrate {
  /**
   * Applies the pending migrations: of the connections `args` names (`--<tech> [name]`, repeated;
   * the name `main` when it is left out), or of every attached connection that has migrations.
   * @throws {DeveloperError} the developer errors of `migrateRunner.run` of `@leyyo/migrate`,
   * `leyyo.columnar.no-compare-and-set` for a database that cannot write its history atomically
   * (Druid, Pinot).
   * @throws {MigrateLockTimeoutError} when another process held a connection's lock too long.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  migrate(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Applies the pending seeds of `DEPLOY_ENV`, selected as `migrate` selects.
   * @throws {DeveloperError} the developer errors of `migrate`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  seed(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Checks the migrations of every attached connection that has some against its history, without
   * the lock: a step the history has and the code does not is logged as a warning (`The history
   * has steps the code does not`). `ColumnarMigrateHost` runs it at bootstrap where the migrations
   * do not run. A history that cannot be read is logged at `debug` and skipped.
   * @throws {DeveloperError} the developer errors of the steps (`leyyo.migrate.duplicate-version`).
   */
  check(): Promise<readonly MigrateCheck[]>;
}

class ColumnarMigrateImpl implements ColumnarMigrate {
  migrate(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(columnarArea, 'migration', args);
  }

  seed(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(columnarArea, 'seed', args);
  }

  check(): Promise<readonly MigrateCheck[]> {
    return migrateRunner.check(columnarArea, 'migration');
  }
}

/** The migrations and the seeds of the attached columnar connections. */
export const columnarMigrate: ColumnarMigrate = new ColumnarMigrateImpl();

// `leyyo run columnar.migrate` and `leyyo run columnar.seed` (`leyyo migrate columnar`).
migrateRunner.defineTasks(columnarArea);
