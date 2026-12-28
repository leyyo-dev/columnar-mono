import {
  connections,
  type ConnectionSpec,
  logger,
  Injectable,
  type Connection,
  OnBootstrap,
  OnShutdown,
  type HookCall,
  healthChecks,
  OnReady,
  OnVerify,
} from '@leyyo/core';
import { ColumnarUnavailableError } from './errors/columnar-unavailable.error.ts';
import { columnars } from './pool.ts';
import type { ColumnarBase } from './base.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('ColumnarHost'));
/** The watch of the pool (`@leyyo/core`): tells of a late attach and keeps the work it began. */
const watch = columnars.$leyyo.watch;

/**
 * How long `ColumnarHost` waits at shutdown for one connection to close before it says so and
 * goes on, in milliseconds: below the 10 s core gives a shutdown hook, so a connection that hangs
 * is named in the log.
 */
export const COLUMNAR_CLOSE_TIMEOUT_MS = 8_000;

// The pool with the methods the package uses itself.

/**
 * Puts the columnar connections into the lifecycle: an eager connection (`.configure({ eager: true })`,
 * `COLUMNAR_<DRIVER>_EAGER`, `COLUMNAR_EAGER`, DuckDB in memory by default) opens at bootstrap, any
 * other on its first call; all close at shutdown. Every connection gets a non-critical health
 * check, `columnar-<name>`, through `healthChecks` of `@leyyo/core` (`UP` and idle until the
 * connection opens); it runs once the application plugs a health package into the core. A
 * connection attached after `connect` ran (inside a bootstrap hook that runs after it, or while
 * the application runs) joins the same way as it is attached. Joins the application when the
 * package is imported; never call it yourself.
 */
@Injectable()
export class ColumnarHost {
  /**
   * Attaches the setups left without `.attach()`, reads the config of every connection (a wrong
   * config stops the start, opened or not), then opens the eager ones; any other opens on its first
   * call (its driver loads its library then). A required one that fails stops the start, an
   * optional one (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    columnars.$leyyo.verify();
    const list = columnars.list();
    // From here on a connection joins as it is attached (record-39).
    watch.begin();
    watch.watch(this._startLate);
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await connections.startAll(specs);
    this._registerChecks();
  }

  /**
   * Waits for the connections attached after `connect` (inside a bootstrap or a ready hook): the
   * config of each was read as it was attached, and an eager one opens then. A wrong config or an
   * eager required connection that cannot open stops the start here, as in `connect`. Runs at
   * `ready` and again at `verify`, after every ready hook; one attached later still opens on its
   * first call (an eager one at once, its failure logged as an error).
   * @throws {ConfigLoadError} and the errors of an eager connection's open.
   */
  @OnReady()
  @OnVerify()
  async connectLate(call?: HookCall): Promise<void> {
    // The start ends at `verify` (and on a direct call): a late one logs its failure from then on.
    await watch.settle(call?.stage !== 'ready');
  }

  /**
   * Brings a connection attached after `connect` into the lifecycle: known to `connections` at
   * once, so its first call opens it; its config read and an eager one opened in the background,
   * waited for by `connectLate` during the start and logged as an error after it. A field, so the
   * same function is watched once however often `connect` runs.
   */
  private readonly _startLate = (database: ColumnarBase): void => {
    const spec = this._specOf(database, false);
    connections.register(spec);
    this._registerChecks([database]);
    const starting = Promise.resolve().then(() => {
      database.$leyyo.options();
      return connections.start(this._specOf(database));
    });
    watch.late(starting, (e) => {
      log.error('A columnar connection attached after the start failed', e, {
        database: database.name,
        driver: database.tech,
      });
    });
  };

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(database: ColumnarBase, isEager = database.$leyyo.isEager()): ConnectionSpec {
    return {
      area: 'columnar',
      name: database.name,
      open: (signal) => database.connect(signal),
      probe: () => connections.probe(database),
      unavailable: () =>
        new ColumnarUnavailableError({
          connection: database.name,
          driver: database.tech,
          op: 'down',
        }),
      direction: database.direction,
      isEager,
    };
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning. A connection that has not closed within `timeoutMs`
   * (`COLUMNAR_CLOSE_TIMEOUT_MS`, 8 s; `0` waits as long as it takes) is logged once as a warning
   * and goes on closing in the background; a later failure of it is logged too.
   */
  @OnShutdown()
  async close(limit?: number | HookCall): Promise<void> {
    // The lifecycle calls a hook with its HookCall: the budget is the default, cut to the time the
    // hook has left; a direct call may give the budget itself.
    const timeoutMs =
      typeof limit === 'number'
        ? limit
        : Math.min(
            COLUMNAR_CLOSE_TIMEOUT_MS,
            limit === undefined || !(limit.timeoutMs > 0) ? Infinity : limit.timeoutMs,
          );
    watch.unwatch();
    connections.stop('columnar');
    // A close builds nothing: a setup left without .attach() was never started.
    const list = columnars.$leyyo.attached();
    const results = await Promise.allSettled(list.map((d) => this._closeWithin(d, timeoutMs)));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('A columnar connection failed to close', r.reason, {
          database: list[index]?.name,
        });
      }
    });
  }

  /**
   * Closes a connection, waiting at most `timeoutMs`; past it the close goes on in the background
   * and its failure is logged there.
   */
  private async _closeWithin(database: ColumnarBase, timeoutMs: number): Promise<void> {
    const closing = database.close();
    if (timeoutMs <= 0) {
      await closing;
      return;
    }
    const fields = { database: database.name };
    // Written by the timer.
    const wait = { isLate: false };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        wait.isLate = true;
        resolve();
      }, timeoutMs);
    });
    const closed = closing.catch((e: unknown) => {
      if (!wait.isLate) {
        throw e;
      }
      log.warn('A columnar connection failed to close', e, fields);
    });
    try {
      await Promise.race([closed, late]);
    } finally {
      clearTimeout(timer);
    }
    if (wait.isLate) {
      log.warn(
        'A columnar connection did not close in time; it goes on closing in the background',
        {
          ...fields,
          timeoutMs,
        },
      );
    }
  }

  /** A non-critical check per connection, `columnar-<name>`, registered once per process. */
  private _registerChecks(list: readonly ColumnarBase[] = columnars.list()): void {
    for (const connection of list) {
      const name = `columnar-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('columnar', name);
    return connection === undefined ? {} : { connection };
  }
}
