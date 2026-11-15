import {
  connections,
  logger,
  Injectable,
  type Connection,
  OnBootstrap,
  OnShutdown,
  packageGuard,
} from '@leyyo/core';
import { ColumnarUnavailableError } from './errors/columnar-unavailable.error.ts';
import { columnarMetrics } from './metrics.ts';
import { columnars, type ColumnarPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = columnars as ColumnarPoolImpl;

/**
 * Puts the columnar connections into the lifecycle: they open at bootstrap and close at shutdown.
 * When the application has imported `@leyyo/app-infra`, every connection gets a non-critical
 * health check, `columnar-<name>`, and `columnarMetrics` measures the operations. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class ColumnarHost {
  /**
   * Attaches the setups left without `.attach()`, then opens every connection; a required one that
   * fails stops the start, an optional one (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    databasePool.verify();
    await Promise.all(
      databasePool.list().map((d) =>
        connections.open({
          area: 'columnar',
          name: d.name,
          open: () => d.connect(),
          probe: () => (d.isConnected ? d.ping() : d.connect()),
          unavailable: () => new ColumnarUnavailableError({ database: d.name, op: 'down' }),
        }),
      ),
    );
    await this._attachInfra();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the name of the connection.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('columnar');
    const list = databasePool.list();
    const results = await Promise.allSettled(list.map((d) => d.close()));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        logger
          .named(this)
          .warn('A columnar connection failed to close', r.reason, { database: list[index]?.name });
      }
    });
  }

  /**
   * A check per connection and the metrics of `columnarMetrics`, when the application has imported
   * `@leyyo/app-infra`; it is never loaded from here, so an application without it gets no infra
   * endpoints.
   */
  private async _attachInfra(): Promise<void> {
    if (!packageGuard.has('@leyyo/app-infra')) {
      return;
    }
    const infra = await import('@leyyo/app-infra');
    columnarMetrics.attach(infra.metrics);
    for (const connection of databasePool.list()) {
      const name = `columnar-${connection.name}`;
      if (!databasePool.checked.has(name)) {
        infra.health.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
        databasePool.checked.add(name);
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('columnar', name);
    return connection === undefined ? {} : { connection };
  }
}
