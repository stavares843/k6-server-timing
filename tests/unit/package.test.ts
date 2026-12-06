import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as mod from '../../k6/index.js';

const read = (p: string) => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

test('every export of the k6 module is declared in index.d.ts', () => {
  const dts = read('k6/index.d.ts');
  for (const name of Object.keys(mod)) {
    assert.match(dts, new RegExp(`export (function|const) ${name}\\b`), name);
  }
});

test('the k6 module imports only k6 built-ins', () => {
  const src = read('k6/index.js');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['k6/execution', 'k6/http', 'k6/metrics']);
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /\brequire\(|process\.|Buffer\b|\?\?|\?\./);
});

test('package.json publishes the CLI and the k6 module', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.bin['k6-server-timing'], 'dist/bin/k6-server-timing.js');
  assert.deepEqual(pkg.files, ['k6', 'dist', 'README.md', 'LICENSE']);
  assert.equal(pkg.exports['./k6'].default, './k6/index.js');
  assert.equal(pkg.exports['./k6'].types, './k6/index.d.ts');
  // The package has no "." entry: the only importable part is the k6 module,
  // which imports k6/* built-ins and cannot load under Node. A top-level
  // "types" would advertise types for a bare import that does not resolve.
  assert.equal(pkg.exports['.'], undefined);
  assert.equal(pkg.types, undefined);
  assert.equal(pkg.main, undefined);
  assert.equal(pkg.engines.node, '>=20');
  assert.equal(pkg.dependencies, undefined);
});
