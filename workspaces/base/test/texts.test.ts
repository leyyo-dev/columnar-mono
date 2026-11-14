import { describe, expect, it } from 'vitest';
import {
  ColumnarAuthenticationError,
  ColumnarDatabaseError,
  ColumnarQueryError,
  ColumnarQuotaError,
  ColumnarTimeoutError,
  ColumnarUnavailableError,
} from '@leyyo/columnar';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule); the package has no literals.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('[2.1] en texts', () => {
  it('[2.1.1] every error class has a text', () => {
    const errors = texts['leyyo.columnar.error'] ?? {};
    const classes = [
      ColumnarAuthenticationError,
      ColumnarDatabaseError,
      ColumnarQueryError,
      ColumnarQuotaError,
      ColumnarTimeoutError,
      ColumnarUnavailableError,
    ];
    for (const cls of classes) {
      expect(errors[cls.name], cls.name).toBeTypeOf('string');
    }
    expect(Object.keys(errors).sort()).toEqual(classes.map((c) => c.name).sort());
  });
});
