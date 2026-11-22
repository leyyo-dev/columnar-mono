import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { ColumnarRedshiftModeItems } from '@leyyo/columnar-redshift';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every value of every exported literal has an en text (the leyyo `txt` rule); the package has no
// error classes of its own.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[columnar-t202] every mode has a text', () => {
    const modes = texts['leyyo.columnar.redshift.ColumnarRedshiftMode'] ?? {};
    for (const mode of ColumnarRedshiftModeItems) {
      assert.equal(typeof modes[mode], 'string', mode);
    }
    testMatch.same(Object.keys(modes).sort(), [...ColumnarRedshiftModeItems].sort());
  });
});
