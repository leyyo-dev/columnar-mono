import {
  migrateLock,
  sqlSplitter,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
  MigrateLeaseLostError,
} from '@leyyo/migrate';
import type { ColumnarBase } from '@leyyo/columnar';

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
 * The migrations of one columnar connection: the history in a record (a JSON object, a field per
 * step), the lock `migrateLock` of `@leyyo/migrate` (on `@leyyo/lock`, in the lock store the
 * application attaches), and the steps run on the connection: code, or a SQL file statement by
 * statement (`sqlSplitter` of `@leyyo/migrate`). Columnar databases have no transaction across DDL (or none at all), so a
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

  /**
   * The history without the lock, read from its record; an empty list while it is missing, which
   * it never writes.
   */
  async applied(): Promise<readonly MigrateHistoryRow[]> {
    return this._rowsOf((await this._history()).entries);
  }

  /**
   * Holds the lock of the connection while `work` runs, the history read from its record.
   * @throws {DeveloperError} when the application attached no lock store (`LockRecords`, `LockCache` or `locks.attach`).
   */
  locked<T>(work: (session: MigrateSession<ColumnarBase>) => Promise<T>): Promise<T> {
    return migrateLock.hold(
      (held) =>
        work({
          applied: async () => this._rowsOf((await this._history()).entries),
          apply: async (step: MigrateStep<ColumnarBase>): Promise<number> => {
            // Another process may hold the lock by now: no step runs without it.
            await held.check();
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
            // Only the holder of the lock writes the history; the compare guards against another
            // writer all the same.
            await held.check();
            if (
              !(await this._db.setRecordIf(COLUMNAR_MIGRATE_HISTORY_KEY, raw, JSON.stringify(next)))
            ) {
              // Another runner wrote the history since it was read: the lock no longer guards this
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
