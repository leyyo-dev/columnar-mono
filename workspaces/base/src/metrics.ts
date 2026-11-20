import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** An operation of a columnar connection that is measured. */
export type ColumnarOperation =
  'connect' | 'execute' | 'insert' | 'ping' | 'get-record' | 'set-record';

/** How an operation ended. */
export type OperationResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the columnar connections, created through `metricFactory` of
 * `@leyyo/core` at their first use. Nothing is measured until the application plugs a metrics
 * package into the core.
 */
export interface ColumnarMetrics {
  /** Counts an operation by how it ended and records how long it took. */
  measured(
    connection: string,
    op: ColumnarOperation,
    result: OperationResult,
    seconds: number,
  ): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

class ColumnarMetricsImpl implements ColumnarMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  measured(
    connection: string,
    op: ColumnarOperation,
    result: OperationResult,
    seconds: number,
  ): void {
    this._operationsMetric().inc({ connection, op, result });
    this._durationMetric().observe({ connection, op }, seconds);
  }

  $testReset(): void {
    this._operations = undefined;
    this._duration = undefined;
  }

  /** `columnar_operations_total`, created at its first use. */
  private _operationsMetric(): MetricCounter {
    this._operations ??= metricFactory.createCounter({
      name: 'columnar_operations_total',
      help: 'Operations of a columnar connection, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    return this._operations;
  }

  /** `columnar_operation_duration_seconds`, created at its first use. */
  private _durationMetric(): MetricHistogram {
    this._duration ??= metricFactory.createHistogram({
      name: 'columnar_operation_duration_seconds',
      help: 'How long an operation of a columnar connection took',
      labelNames: ['connection', 'op'],
    });
    return this._duration;
  }
}

/** The metrics of the columnar connections of the process. */
export const columnarMetrics: ColumnarMetrics = new ColumnarMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.columnar.metrics', () => {
  columnarMetrics.$testReset();
});
