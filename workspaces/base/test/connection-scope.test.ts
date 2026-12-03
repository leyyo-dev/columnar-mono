import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, Field, testResets, type HookSet } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  ColumnarConnectionScopeItems,
  ColumnarHost,
  ColumnarSetup,
  columnars,
  type ColumnarConnectionScope,
  type ColumnarHook,
  type ColumnarOptions,
  type ColumnarSettings,
} from '@leyyo/columnar';
import en from '../src/assets/i18n/en.json' with { type: 'json' };
import { FakeDatabase, FakeSetup, type FakeNative } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  columnars.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

@Config('columnar.test.ScopedFakeConfig', { prefix: 'COLUMNAR_SCOPED_FAKE', onDemand: true })
class ScopedFakeConfig implements ColumnarOptions {
  @Field('leyyo.core.Integer')
  queryTimeoutMs!: number;
}

/**
 * A fake database with a config whose options ask for a client per request, as a driver that
 * turns its config's values (`toOptions`) might.
 */
class ScopedDatabase extends FakeDatabase {
  static scoped(name?: string): ColumnarSetup<ScopedDatabase, ColumnarOptions, ScopedFakeConfig> {
    return new ColumnarSetup<ScopedDatabase, ColumnarOptions, ScopedFakeConfig>(
      name,
      (settings, n, _library, hooks) => new ScopedDatabase(n, settings, undefined, hooks),
      ScopedFakeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: ColumnarSettings<ColumnarOptions, ScopedFakeConfig>,
    library: FakeNative | undefined,
    hooks: HookSet<ColumnarHook> | undefined,
  ) {
    super(name, settings, library, hooks);
  }

  protected override toOptions(values: ColumnarOptions): ColumnarOptions {
    return { queryTimeoutMs: values.queryTimeoutMs, connectionScope: 'request' };
  }
}

/** A fake database that opens a client per request, as an edge driver would. */
class EdgeDatabase extends FakeDatabase {
  static edge(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, library, hooks) => new EdgeDatabase(n, settings, library, hooks),
      undefined,
    );
  }

  protected override get connectionScopes(): readonly ColumnarConnectionScope[] {
    return ['process', 'request'];
  }
}

describe('connection scope', () => {
  test('[columnar-t228] a connection runs for the process; a driver without request refuses it at attach, or at start from a config; the lazy open stays', async () => {
    config.load({ sources: [testTool.source()] });
    const main = FakeDatabase.create('main').configure({ eager: true }).attach();
    const given = FakeDatabase.create('given')
      .configure({ connectionScope: 'process', eager: false })
      .attach();
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    // The scope does not change when a connection opens (dsr.3.8): read at start, opened on use.
    const host = new ColumnarHost();
    await host.connect();
    assert.equal(main.isConnected, true);
    assert.equal(given.isConnected, false);
    await given.ping();
    assert.equal(given.isConnected, true);
    await host.close();
    assert.equal(
      testTool.codeOf(() =>
        FakeDatabase.create('edge').configure({ connectionScope: 'request' }).attach(),
      ),
      'leyyo.columnar.unsupported-scope',
    );

    connections.$testReset();
    columnars.$testReset();
    config.$testReset();
    ScopedDatabase.scoped().configure(ScopedFakeConfig).attach();
    config.load({ sources: [testTool.source({ COLUMNAR_SCOPED_FAKE_QUERY_TIMEOUT_MS: '1000' })] });
    assert.equal(
      await testTool.rejectionCodeOf(new ColumnarHost().connect()),
      'leyyo.columnar.unsupported-scope',
    );
  });

  test('[columnar-t229] a driver that runs per request takes the request scope; every scope has a text', async () => {
    config.load({ sources: [testTool.source()] });
    const edge = EdgeDatabase.edge('edge').configure({ connectionScope: 'request' }).attach();
    assert.equal(edge.connectionScope, 'request');
    const host = new ColumnarHost();
    await host.connect();
    assert.equal(edge.isConnected, false);
    await edge.ping();
    assert.equal(edge.isConnected, true);
    await host.close();

    // Never eager with the request scope: `eager: true` is refused at attach, `COLUMNAR_EAGER` at
    // start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeDatabase.edge('eager').configure({ connectionScope: 'request', eager: true }).attach(),
      ),
      'leyyo.columnar.eager-request',
    );
    connections.$testReset();
    columnars.$testReset();
    config.$testReset();
    EdgeDatabase.edge('edge').configure({ connectionScope: 'request' }).attach();
    config.load({ sources: [testTool.source({ COLUMNAR_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new ColumnarHost().connect()),
      'leyyo.columnar.eager-request',
    );

    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.columnar.ColumnarConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...ColumnarConnectionScopeItems].sort());
  });
});
