import {
  migrateLease,
  sqlSplitter,
  type LeaseStore,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
  MigrateLeaseLostError,
} from '@leyyo/migrate';
import type { ColumnarBase } from '@leyyo/columnar';

/** The record of the lease: `{owner}|{until}`. */
export const COLUMNAR_MIGRATE_LEASE_KEY = 'leyyo-migrate:lease';
/** The record of the history: a JSON object, a field per step (`migration:3`). */
export const COLUMNAR_MIGRATE_HISTORY_KEY = 'leyyo-migrate:history';
/** The kinds of steps, as the fields of the history start. */
const KINDS: readonly MigrateKind[] = ['migration', 'seed'];

/** A step in the history record. */
interface HistoryEntry {
  readonly name: string;
  readonly checksum: string | null;
  readonly appliedAt: string;
  readonly durationMs: number;
}

/**
 * The lease of a connection's migrations: a record of the database (`setRecordIf` of `@leyyo/columnar`,
 * written atomically in each database's own way), taken while it is missing or its holder's time is
 * up, moved on only from the value read. Its time is the clock of the process that wrote it.
 */
class ColumnarLeaseStore implements LeaseStore {
  constructor(private readonly _db: ColumnarBase) {}

  async take(owner: string, until: number): Promise<boolean> {
    const state = `${owner}|${String(until)}`;
    if (await this._db.setRecordIf(COLUMNAR_MIGRATE_LEASE_KEY, undefined, state)) {
      return true;
    }
    const now = await this._db.getRecord(COLUMNAR_MIGRATE_LEASE_KEY);
    if (now === undefined || Number(now.slice(now.lastIndexOf('|') + 1)) > Date.now()) {
      // Given up just now (the next poll takes it), or still held.
      return false;
    }
    return this._db.setRecordIf(COLUMNAR_MIGRATE_LEASE_KEY, now, state);
  }

  async renew(owner: string, until: number): Promise<boolean> {
    const now = await this._db.getRecord(COLUMNAR_MIGRATE_LEASE_KEY);
    if (now?.startsWith(`${owner}|`) !== true) {
      return false;
    }
    return this._db.setRecordIf(COLUMNAR_MIGRATE_LEASE_KEY, now, `${owner}|${String(until)}`);
  }

  async release(owner: string): Promise<void> {
    const now = await this._db.getRecord(COLUMNAR_MIGRATE_LEASE_KEY);
    if (now?.startsWith(`${owner}|`) === true) {
      await this._db.setRecordIf(COLUMNAR_MIGRATE_LEASE_KEY, now, undefined);
    }
  }
}

/**
 * The migrations of one columnar connection: the history in a record (a JSON object, a field per
 * step), the lock a lease record (`migrateLease` of `@leyyo/migrate` over `setRecordIf`), and the
 * steps run on the connection: code, or a SQL file statement by statement (`sqlSplitter` of
 * `@leyyo/migrate`). Columnar databases have no transaction across DDL (or none at all), so a
 * failing step may leave part of its work done (and not recorded): steps are written to run again
 * (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`).
 */
export class ColumnarMigrateTarget implements MigrateTarget<ColumnarBase> {
  readonly area = 'columnar';
  readonly tech: string;
  readonly name: string;

  constructor(private readonly _db: ColumnarBase) {
    this.tech = _db.tech;
    this.name = _db.name;
  }

  /** Holds the lease of the connection while `work` runs, the history read from its record. */
  locked<T>(work: (session: MigrateSession<ColumnarBase>) => Promise<T>): Promise<T> {
    return migrateLease.hold(
      new ColumnarLeaseStore(this._db),
      (held) =>
        work({
          applied: async () => this._rowsOf((await this._history()).entries),
          apply: async (step: MigrateStep<ColumnarBase>): Promise<number> => {
            // Another process may hold the lease by now: no step runs without it.
            held.check();
            const startedAt = Date.now();
            await (step.text === undefined ? step.run?.(this._db) : this._runFile(step.text));
            const durationMs = Date.now() - startedAt;
            const { raw, entries } = await this._history();
            const next: Record<string, HistoryEntry> = {
              ...entries,
              [`${step.kind}:${String(step.version)}`]: {
                name: step.name,
                checksum: step.checksum ?? null,
                appliedAt: new Date(startedAt).toISOString(),
                durationMs,
              },
            };
            // Only the holder of the lease writes the history; the check guards against another
            // writer all the same.
            held.check();
            if (
              !(await this._db.setRecordIf(COLUMNAR_MIGRATE_HISTORY_KEY, raw, JSON.stringify(next)))
            ) {
              // Another runner wrote the history since it was read: the lease no longer guards this
              // run, so it stops; the step stays unrecorded and runs again on the next run.
              throw new MigrateLeaseLostError({ connection: `${this.tech}/${this.name}` });
            }
            return durationMs;
          },
        }),
      { connection: `${this.tech}/${this.name}` },
    );
  }

  /** The history record as it is, and its steps. */
  private async _history(): Promise<{
    readonly raw: string | undefined;
    readonly entries: Readonly<Record<string, HistoryEntry>>;
  }> {
    const raw = await this._db.getRecord(COLUMNAR_MIGRATE_HISTORY_KEY);
    return {
      raw,
      entries: raw === undefined ? {} : (JSON.parse(raw) as Record<string, HistoryEntry>),
    };
  }

  /** The rows of the engine from the history record. */
  private _rowsOf(entries: Readonly<Record<string, HistoryEntry>>): readonly MigrateHistoryRow[] {
    return Object.entries(entries).flatMap(([field, entry]) => {
      const [kind, version] = field.split(':');
      if (!KINDS.includes(kind as MigrateKind) || version === undefined) {
        return [];
      }
      return [
        {
          kind: kind as MigrateKind,
          version: Number(version),
          name: entry.name,
          checksum: entry.checksum,
        },
      ];
    });
  }

  /** Runs a SQL file, statement by statement. */
  private async _runFile(text: string): Promise<void> {
    for (const statement of sqlSplitter.split(text, this.tech)) {
      await this._db.execute(statement);
    }
  }
}
