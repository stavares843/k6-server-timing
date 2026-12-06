import test from 'node:test';
import assert from 'node:assert/strict';
import { parseServerTiming, getServerTimingHeader } from '../../k6/index.js';

const brief = (list: any[]) => list.map((m) => [m.name, m.duration, m.description, m.hasDuration]);

test('spec example: several metrics with dur and desc', () => {
  const out = parseServerTiming('miss, db;dur=53, app;dur=47.2');
  assert.deepEqual(brief(out), [
    ['miss', 0, '', false],
    ['db', 53, '', true],
    ['app', 47.2, '', true],
  ]);
});

test('spec example: desc only, and dur with quoted desc', () => {
  const out = parseServerTiming('customView, dc;desc=atl, cache;desc="Cache Read";dur=23.2');
  assert.deepEqual(brief(out), [
    ['customView', 0, '', false],
    ['dc', 0, 'atl', false],
    ['cache', 23.2, 'Cache Read', true],
  ]);
});

test('spec example: total;dur=123.4', () => {
  assert.deepEqual(brief(parseServerTiming('total;dur=123.4')), [['total', 123.4, '', true]]);
});

test('the task example', () => {
  const out = parseServerTiming('app;dur=53.9, db;dur=8.7;desc="Primary", cache;desc=hit');
  assert.deepEqual(brief(out), [
    ['app', 53.9, '', true],
    ['db', 8.7, 'Primary', true],
    ['cache', 0, 'hit', false],
  ]);
});

test('quoted desc may contain commas, semicolons and escaped quotes', () => {
  const out = parseServerTiming('db;desc="a, b; c \\"quoted\\" \\\\ end";dur=1, app;dur=2');
  assert.equal(out.length, 2);
  assert.equal(out[0].description, 'a, b; c "quoted" \\ end');
  assert.equal(out[0].duration, 1);
  assert.equal(out[1].name, 'app');
});

test('multiple header lines as an array, and as k6 joins them', () => {
  const lines = ['app;dur=10', 'db;dur=3;desc="x, y"'];
  const joined = lines.join(', ');
  assert.deepEqual(parseServerTiming(lines), parseServerTiming(joined));
  assert.deepEqual(brief(parseServerTiming(joined)), [
    ['app', 10, '', true],
    ['db', 3, 'x, y', true],
  ]);
});

test('parameter names are case-insensitive', () => {
  const [m] = parseServerTiming('db;DUR=12.5;Desc="Primary"');
  assert.equal(m.duration, 12.5);
  assert.equal(m.description, 'Primary');
  assert.deepEqual(m.params, { dur: '12.5', desc: 'Primary' });
});

test('only the first dur and desc count', () => {
  const [m] = parseServerTiming('db;dur=1;dur=2;desc=a;desc=b');
  assert.equal(m.duration, 1);
  assert.equal(m.description, 'a');
});

test('OWS around separators and empty list elements', () => {
  const out = parseServerTiming(' , app ; dur = 5 ;desc = "x" ,, db;dur=1 ,');
  assert.deepEqual(brief(out), [
    ['app', 5, 'x', true],
    ['db', 1, '', true],
  ]);
});

test('unparseable dur becomes 0, partial number keeps its prefix', () => {
  assert.equal(parseServerTiming('a;dur=abc')[0].duration, 0);
  assert.equal(parseServerTiming('a;dur=')[0].duration, 0);
  assert.equal(parseServerTiming('a;dur')[0].hasDuration, true);
  assert.equal(parseServerTiming('a;dur=12ms')[0].duration, 12);
  assert.equal(parseServerTiming('a;dur=.5')[0].duration, 0.5);
  assert.equal(parseServerTiming('a;dur=1e2')[0].duration, 100);
  assert.equal(parseServerTiming('a;dur="7.5"')[0].duration, 7.5);
});

test('validDuration tells a real 0 from a dur that did not parse', () => {
  const valid = (h) => parseServerTiming(h).map((m) => [m.name, m.duration, m.validDuration]);
  assert.deepEqual(valid('a;dur=0, b;dur=abc, c;dur=, d;dur, e;desc=x, f;dur=12ms, g;dur=""'), [
    ['a', 0, true],
    ['b', 0, false],
    ['c', 0, false],
    ['d', 0, false],
    ['e', 0, false],
    ['f', 12, true],
    ['g', 0, false],
  ]);
});

test('unknown params are kept, params without a value are empty', () => {
  const [m] = parseServerTiming('cache;hit;region=eu');
  assert.deepEqual(m.params, { hit: '', region: 'eu' });
});

test('malformed entries are skipped, the rest survive', () => {
  const cases = [
    ['"bad";dur=1, app;dur=2', [['app', 2, '', true]]],
    ['app dur=1, db;dur=2', [['db', 2, '', true]]],
    ['app;=1, db;dur=2', [['db', 2, '', true]]],
    ['app;dur=1;desc="unterminated, db;dur=2', []],
    ['app;desc="x"junk;dur=1, db;dur=2', [['db', 2, '', true]]],
    ['@@@, db;dur=2', [['db', 2, '', true]]],
    ['db;dur=2, (bad)', [['db', 2, '', true]]],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(brief(parseServerTiming(input)), expected, input);
  }
});

test('empty, missing and non-string input never throw', () => {
  assert.deepEqual(parseServerTiming(''), []);
  assert.deepEqual(parseServerTiming(undefined), []);
  assert.deepEqual(parseServerTiming(null), []);
  assert.deepEqual(parseServerTiming('   ,  '), []);
  assert.deepEqual(brief(parseServerTiming(42)), [['42', 0, '', false]]);
});

test('header lookup is case-insensitive and joins arrays', () => {
  assert.equal(getServerTimingHeader({ 'Server-Timing': 'a;dur=1' }), 'a;dur=1');
  assert.equal(getServerTimingHeader({ 'server-timing': 'a;dur=1' }), 'a;dur=1');
  assert.equal(getServerTimingHeader({ 'SERVER-TIMING': ['a;dur=1', 'b;dur=2'] }), 'a;dur=1, b;dur=2');
  assert.equal(getServerTimingHeader({ 'Content-Type': 'x' }), undefined);
  assert.equal(getServerTimingHeader(undefined), undefined);
});
