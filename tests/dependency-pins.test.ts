import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const pkg = read('package.json');
const lock = read('package-lock.json').packages[''];
const sections = ['dependencies', 'devDependencies'] as const;

test('package.json pins exact versions', () => {
  for (const s of sections) {
    for (const [name, v] of Object.entries<string>(pkg[s])) {
      assert.match(v, /^\d+\.\d+\.\d+$/, `${s}.${name} is not pinned: ${v}`);
    }
  }
});

test('package.json matches lockfile root', () => {
  for (const s of sections) {
    assert.deepEqual(pkg[s], lock[s], `${s} differs from package-lock.json`);
  }
});
