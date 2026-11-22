import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  ColumnarAuthenticationError,
  ColumnarConflictError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
} from '@leyyo/columnar';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule); the package has no literals.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[columnar-t77] every error class has a text', () => {
    const errors = texts['leyyo.columnar.error'] ?? {};
    const classes = [
      ColumnarAuthenticationError,
      ColumnarConflictError,
      ColumnarDatabaseError,
      ColumnarQueryError,
      ColumnarQuotaError,
      ColumnarTimeoutError,
      ColumnarUnavailableError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });
});
