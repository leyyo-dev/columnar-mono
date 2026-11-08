import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the columnar base uses it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the columnar base uses it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the columnar base needs. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/** An operation of a columnar connection that is measured. */
export type ColumnarOperation = 'connect' | 'execute' | 'insert' | 'ping';

/** How an operation ended. */
export type OperationResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the columnar connections. Nothing is measured until the host
 * attaches them, which it does only when the application has imported `@leyyo/app-infra`.
 */
export interface ColumnarMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /** Counts an operation by how it ended and records how long it took. */
  measured(
    connection: string,
    op: ColumnarOperation,
    result: OperationResult,
    seconds: number,
  ): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class ColumnarMetricsImpl implements ColumnarMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = factory.createCounter({
      name: 'columnar_operations_total',
      help: 'Operations of a columnar connection, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = factory.createHistogram({
      name: 'columnar_operation_duration_seconds',
      help: 'How long an operation of a columnar connection took',
      labelNames: ['connection', 'op'],
    });
  }

  measured(
    connection: string,
    op: ColumnarOperation,
    result: OperationResult,
    seconds: number,
  ): void {
    this._operations?.inc({ connection, op, result });
    this._duration?.observe({ connection, op }, seconds);
  }

  $testReset(): void {
    this._operations = undefined;
    this._duration = undefined;
  }
}

/** The metrics of the columnar connections of the process. */
export const columnarMetrics: ColumnarMetrics = new ColumnarMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.columnar.metrics', () => {
  columnarMetrics.$testReset();
});
