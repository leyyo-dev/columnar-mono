import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  config,
  connections,
  Injectable,
  OnBootstrap,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ColumnarHost, columnars, ColumnarUnavailableError } from '@leyyo/columnar';
import { FakeDatabase } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** What the application's bootstrap hook of a test does; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void } = {
  bootstrap: () => undefined,
};

/** An application class whose bootstrap hook runs after `ColumnarHost` opened the connections. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [ColumnarHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }
}

function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source(env, 'env')] });
}

describe('columnar connections attached after the host took its list (record-39)', () => {
  test('[columnar-t264] a connection attached in a bootstrap hook after the host has its health check, opens on its first call and closes at shutdown', async () => {
    const infra = testTool.infra();
    load();
    let late: FakeDatabase | undefined;
    steps.bootstrap = () => {
      late = FakeDatabase.create('late').configure({ eager: false }).attach();
    };
    const lifecycle = testTool.lifecycle([ColumnarHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.ok(late !== undefined);
      assert.equal(late.isConnected, false);
      assert.equal(connections.find('columnar', 'late')?.isIdle, true);
      assert.ok(infra.checks.has('columnar-late'));
      await late.ping();
      assert.equal(late.isConnected, true);
      assert.equal(late.opened.length, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
    assert.equal(late.opened[0]?.isClosed, true);
  });

  test('[columnar-t265] an eager connection attached in a bootstrap hook that cannot open fails the start with ColumnarUnavailableError', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => {
      const late = FakeDatabase.create('late').configure({ eager: true }).attach();
      late.failOpen = new ColumnarUnavailableError({
        connection: late.name,
        driver: late.tech,
        op: 'connect',
      });
    };
    const lifecycle = testTool.lifecycle([ColumnarHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'ColumnarHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof ColumnarUnavailableError, String(error.$causes[0]));
    assert.equal(lifecycle.state, 'failed');
  });
});
