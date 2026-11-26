import type { HookSet } from '@leyyo/core';
import {
  ColumnarAuthenticationError,
  ColumnarTimeoutError,
  ColumnarBase,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarSetup,
  ColumnarUnavailableError,
  type ColumnarErrorClass,
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
  type ColumnarOptions,
  type ColumnarSettings,
  type ColumnarHook,
} from '@leyyo/columnar';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { sql: string; params?: ColumnarParams }[];
  readonly inserts: { table: string; rows: readonly ColumnarRow[] }[];
  next?: ColumnarResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** The kinds of error the fake library throws; the fake driver maps them. */
export type FakeKind = 'query' | 'quota' | 'unavailable' | 'session' | 'auth' | 'timeout' | 'other';

/** An error of the fake library, with the kind the fake maps it by: a native error, like a library's. */
export type FakeLibraryError = Error & {
  readonly name: 'FakeLibraryError';
  readonly kind: FakeKind;
};

/** Creates an error of the fake library. */
export function fakeLibraryError(kind: FakeKind, message = ''): FakeLibraryError {
  return Object.assign(new Error(message), { name: 'FakeLibraryError' as const, kind });
}

/** Whether `e` is an error of the fake library; matched by its name, like a library's class. */
function isFakeLibraryError(e: unknown): e is FakeLibraryError {
  return e instanceof Error && e.name === 'FakeLibraryError';
}

/** What `.native(...)` gives the fake driver. */
export interface FakeNative {
  readonly hasParams?: boolean;
  readonly hasInsert?: boolean;
}

/** The setup of `FakeDatabase`: `.configure({})`, `.native(...)`, `.attach()`. */
export class FakeSetup extends ColumnarSetup<
  FakeDatabase,
  ColumnarOptions,
  ColumnarOptions,
  FakeNative
> {}

/** A columnar driver over the fake client, for the tests of the base. */
export class FakeDatabase extends ColumnarBase<FakeClient> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  /** When set, `open` waits for it before it gives the client. */
  openGate: Promise<void> | undefined;
  /** When set, `shut` waits for it before the client counts as closed. */
  shutGate: Promise<void> | undefined;
  /** When set, the open client's server does not answer, as after a network cut or a restart. */
  isDropped = false;
  /** Every client `open` gave. */
  readonly opened: FakeClient[] = [];
  /** The options the setup collected. */
  override readonly hasParams: boolean;
  override readonly hasInsert: boolean;

  static create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, library, hooks) => new FakeDatabase(n, settings, library, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarOptions, ColumnarOptions>,
    library: FakeNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super('fake', name, settings, library, hooks);
    this.hasParams = library?.hasParams ?? true;
    this.hasInsert = library?.hasInsert ?? true;
  }

  /** The time limit of a statement, as a driver reads it (`queryLimitMs` of the base). */
  get limitMs(): number | undefined {
    return this.queryLimitMs;
  }

  /** The time limit of a cancel, as a driver reads it (`cancelLimitMs` of the base). */
  get cancelMs(): number | undefined {
    return this.cancelLimitMs;
  }

  /** Logs a cancel that failed, as a driver does (`warnNotStopped` of the base). */
  notStopped(e: unknown, params: Readonly<Record<string, unknown>>): void {
    this.warnNotStopped(e, params);
  }

  /** The options, as the driver reads them when it opens. */
  get options(): ColumnarOptions {
    return this.resolved();
  }

  protected async open(): Promise<FakeClient> {
    await this.openGate;
    if (this.failOpen !== undefined) {
      throw this.failOpen;
    }
    const client: FakeClient = { calls: [], inserts: [], isClosed: false };
    this.opened.push(client);
    return client;
  }

  protected async shut(native: FakeClient): Promise<void> {
    await this.shutGate;
    native.isClosed = true;
  }

  protected run<R>(
    native: FakeClient,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
    if (this.isDropped) {
      return Promise.reject(fakeLibraryError('unavailable', 'dropped'));
    }
    native.calls.push(params === undefined ? { sql } : { sql, params });
    return this._next(native, { rows: [] }) as Promise<ColumnarResult<R>>;
  }

  protected async append(
    native: FakeClient,
    table: string,
    rows: readonly ColumnarRow[],
  ): Promise<void> {
    native.inserts.push({ table, rows });
    await this._next(native, undefined);
  }

  protected errorClassOf(e: unknown): ColumnarErrorClass | undefined {
    if (!isFakeLibraryError(e)) {
      return undefined;
    }
    return e.kind === 'query'
      ? ColumnarQueryError
      : e.kind === 'quota'
        ? ColumnarQuotaError
        : e.kind === 'unavailable' || e.kind === 'session'
          ? ColumnarUnavailableError
          : e.kind === 'auth'
            ? ColumnarAuthenticationError
            : e.kind === 'timeout'
              ? ColumnarTimeoutError
              : undefined;
  }

  protected override readonly isSessionLost = (e: unknown): boolean =>
    isFakeLibraryError(e) && e.kind === 'session';

  /** Gives or throws what the test set for the next call. */
  private _next(native: FakeClient, fallback: unknown): Promise<unknown> {
    const next = native.next;
    native.next = undefined;
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return Promise.resolve(next ?? fallback);
  }
}

/** Another driver class, for the class checks of the pool. */
export class OtherDatabase extends FakeDatabase {
  static override create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, library, hooks) => new OtherDatabase(n, settings, library, hooks),
      undefined,
    );
  }
}
