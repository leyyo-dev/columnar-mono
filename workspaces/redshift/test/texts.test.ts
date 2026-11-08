import { describe, expect, it } from 'vitest';
import { ColumnarRedshiftModeItems } from '@leyyo/columnar-redshift';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every value of every exported literal has an en text (the leyyo `txt` rule); the package has no
// error classes of its own.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('[5.1] en texts', () => {
  it('[5.1.1] every mode has a text', () => {
    const modes = texts['leyyo.columnar.redshift.ColumnarRedshiftMode'] ?? {};
    for (const mode of ColumnarRedshiftModeItems) {
      expect(modes[mode], mode).toBeTypeOf('string');
    }
    expect(Object.keys(modes).sort()).toEqual([...ColumnarRedshiftModeItems].sort());
  });
});
