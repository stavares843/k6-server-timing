import test from 'node:test';
import assert from 'node:assert/strict';
import { percentile, summarize, Series, parseDurationMs } from '../../dist/lib/stats.js';

test('percentile interpolates between closest ranks like k6', () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(v, 0), 1);
  assert.equal(percentile(v, 100), 10);
  assert.equal(percentile(v, 50), 5.5);
  assert.ok(Math.abs(percentile(v, 90) - 9.1) < 1e-12);
  assert.ok(Math.abs(percentile(v, 95) - 9.55) < 1e-12);
  assert.ok(Math.abs(percentile(v, 99) - 9.91) < 1e-12);
});

test('percentile edge cases', () => {
  assert.ok(Number.isNaN(percentile([], 50)));
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([2, 2, 2], 95), 2);
  assert.throws(() => percentile([1, 2], 101), RangeError);
  assert.throws(() => percentile([1, 2], NaN), RangeError);
});

test('percentile on 1..1000 matches the closed form', () => {
  const v = Array.from({ length: 1000 }, (_, i) => i + 1);
  for (const p of [50, 90, 95, 99]) assert.ok(Math.abs(percentile(v, p) - (1 + (p / 100) * 999)) < 1e-9, String(p));
});

test('Series grows, sorts numerically and summarize reports all stats', () => {
  const s = new Series();
  const input = [];
  for (let i = 0; i < 500; i++) input.push(((i * 7919) % 500) / 10);
  for (const v of input) s.push(v);
  assert.equal(s.length, 500);
  const sorted = s.sortedValues();
  assert.deepEqual([...sorted], [...input].sort((a, b) => a - b));
  const sum = summarize(sorted);
  assert.equal(sum.count, 500);
  assert.equal(sum.min, 0);
  assert.equal(sum.max, 49.9);
  assert.ok(Math.abs(sum.mean - 24.95) < 1e-9);
  assert.equal(sum.p50, percentile(sorted, 50));
  // 10 > 9 numerically, which a string sort would get wrong
  const t = new Series();
  [10, 9, 100].forEach((x) => t.push(x));
  assert.deepEqual([...t.sortedValues()], [9, 10, 100]);
});

test('summarize of nothing', () => {
  const s = summarize(new Float64Array(0));
  assert.equal(s.count, 0);
  assert.ok(Number.isNaN(s.p95));
});

test('parseDurationMs', () => {
  assert.equal(parseDurationMs('30s'), 30000);
  assert.equal(parseDurationMs('1m30s'), 90000);
  assert.equal(parseDurationMs('250ms'), 250);
  assert.equal(parseDurationMs('2'), 2000);
  assert.throws(() => parseDurationMs('soon'), /cannot read duration/);
  assert.throws(() => parseDurationMs('1m junk'), /cannot read duration/);
});
