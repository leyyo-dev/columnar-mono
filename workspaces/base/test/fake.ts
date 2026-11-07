import {
  ColumnarDatabase,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarSetup,
  type ColumnarErrorClass,
  type ColumnarParams,
  type ColumnarResult,
  type ColumnarRow,
  type ColumnarSetupOptions,
} from '@leyyo/columnar';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { sql: string; params?: ColumnarParams }[];
  readonly inserts: { table: string; rows: readonly ColumnarRow[] }[];
  next?: ColumnarResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** An error of the fake library, with the kind the fake maps it by. */
export class FakeLibraryError extends Error {
  readonly kind: 'query' | 'quota' | 'other';

  constructor(kind: 'query' | 'quota' | 'other', message = '') {
    super(message);
    this.kind = kind;
  }
}

/** The options of the fake driver's own method. */
export interface FakeOptions {
  readonly hasParams?: boolean;
  readonly hasInsert?: boolean;
}

/** Options a fake setup collects, by setup method. */
export interface FakeSetupOptions extends ColumnarSetupOptions {
  readonly fake?: FakeOptions;
  readonly other?: FakeOptions;
}

/** The setup of `FakeDatabase`: `.fake(...)` or `.other(...)`, never both. */
export class FakeSetup extends ColumnarSetup<FakeDatabase, FakeSetupOptions> {
  /** The fake's own options. */
  fake(options: FakeOptions): this {
    return this.set('fake', options);
  }

  /** The fake's second mode. */
  other(options: FakeOptions): this {
    return this.set('other', options);
  }
}

/** A columnar driver over the fake client, for the tests of the base. */
export class FakeDatabase extends ColumnarDatabase<FakeClient> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  /** The options the setup collected. */
  readonly options: Readonly<FakeSetupOptions>;
  override readonly hasParams: boolean;
  override readonly hasInsert: boolean;

  static create(name?: string): FakeSetup {
    return new FakeSetup(name, (o, n) => new FakeDatabase(n, o), ['fake', 'other']);
  }

  protected constructor(name: string | undefined, options: Readonly<FakeSetupOptions>) {
    super('fake', name);
    this.options = options;
    this.hasParams = (options.fake ?? options.other)?.hasParams ?? true;
    this.hasInsert = (options.fake ?? options.other)?.hasInsert ?? true;
  }

  protected open(): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      return Promise.reject(this.failOpen);
    }
    return Promise.resolve({ calls: [], inserts: [], isClosed: false });
  }

  protected shut(native: FakeClient): Promise<void> {
    native.isClosed = true;
    return Promise.resolve();
  }

  protected run<R>(
    native: FakeClient,
    sql: string,
    params?: ColumnarParams,
  ): Promise<ColumnarResult<R>> {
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
    if (!(e instanceof FakeLibraryError)) {
      return undefined;
    }
    return e.kind === 'query'
      ? ColumnarQueryError
      : e.kind === 'quota'
        ? ColumnarQuotaError
        : undefined;
  }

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
    return new FakeSetup(name, (o, n) => new OtherDatabase(n, o), ['fake', 'other']);
  }
}
