import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The `.ts` files under `folder`, its subfolders included. */
function sourcesOf(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(e.parentPath, e.name));
}

describe('the package', () => {
  test('[columnar-t244] never depends on @leyyo/app-infra: not in package.json, not imported by src', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    for (const section of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
      'devDependencies',
    ]) {
      const names = Object.keys(manifest[section] ?? {});
      assert.ok(!names.includes('@leyyo/app-infra'), section);
    }
    const sources = sourcesOf(join(ROOT, 'src'));
    assert.ok(sources.length > 0);
    for (const file of sources) {
      assert.ok(!readFileSync(file, 'utf8').includes('@leyyo/app-infra'), file);
    }
  });
});
