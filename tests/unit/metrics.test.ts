import test from 'node:test';
import assert from 'node:assert/strict';
import { state, resetState } from '../helpers/k6-stubs/state.js';

// Importing the module is the init context: the two built-in metrics exist now.
const mod = await import('../../k6/index.js');
const { trackServerTiming, createServerTimingMetrics, metricNameFor } = mod;

const builtIns = new Map(state.metrics);
function freshState() {
  resetState();
  for (const [k, v] of builtIns) {
    v.samples = [];
    state.metrics.set(k, v);
  }
}

const res = (headers: Record<string, string>, url = 'http://localhost/users/1') => ({ headers, request: { url } });

test('built-in metrics are created at import time', () => {
  assert.equal(builtIns.get('server_timing').type, 'trend');
  assert.equal(builtIns.get('server_timing').isTime, true);
  assert.equal(builtIns.get('server_timing_missing').type, 'rate');
  assert.equal(builtIns.get('server_timing_invalid').type, 'counter');
});

test('records every timing with a dur, tagged by name', () => {
  freshState();
  const entries = trackServerTiming(res({ 'Server-Timing': 'app;dur=53.9, db;dur=8.7;desc="Primary", cache;desc=hit' }), {
    tags: { name: 'GET /users/:id' },
  });
  assert.equal(entries.length, 3);
  assert.deepEqual(state.metrics.get('server_timing').samples, [
    { value: 53.9, tags: { name: 'GET /users/:id', timing: 'app' } },
    { value: 8.7, tags: { name: 'GET /users/:id', timing: 'db' } },
  ]);
  assert.deepEqual(state.metrics.get('server_timing_missing').samples, [{ value: 0, tags: { name: 'GET /users/:id' } }]);
});

test('without tags.name the URL is not used as the route, and a warning is logged once', () => {
  freshState();
  const warnings = [];
  const warn = console.warn;
  console.warn = (m) => warnings.push(m);
  try {
    trackServerTiming(res({ 'server-timing': 'db;dur=1' }, 'http://x/users/1?token=abc'));
    trackServerTiming(res({ 'server-timing': 'db;dur=2' }, 'http://x/users/2'));
  } finally {
    console.warn = warn;
  }
  const samples = state.metrics.get('server_timing').samples;
  assert.equal(samples.length, 2);
  assert.ok(samples.every((s) => !('name' in s.tags)));
  assert.ok(state.metrics.get('server_timing_missing').samples.every((s) => !('name' in s.tags)));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /without tags\.name/);
});

test('a missing or empty header counts as missing', () => {
  freshState();
  trackServerTiming(res({ 'Content-Type': 'text/plain' }), { tags: { name: 'r' } });
  trackServerTiming(res({ 'Server-Timing': ' , "junk"' }), { tags: { name: 'r' } });
  trackServerTiming({ headers: {}, status: 0 }, { tags: { name: 'r' } });
  assert.deepEqual(
    state.metrics.get('server_timing_missing').samples.map((s) => s.value),
    [1, 1, 1]
  );
  assert.equal(state.metrics.get('server_timing').samples.length, 0);
});

test('per-name trends get samples without the timing tag', () => {
  freshState();
  const made = createServerTimingMetrics(['app', 'db', 'ext-api']);
  assert.deepEqual(Object.keys(made), ['app', 'db', 'ext-api']);
  assert.ok(state.metrics.get('server_timing_ext_api'));
  state.initContext = false;
  trackServerTiming(res({ 'Server-Timing': 'db;dur=4, ext-api;dur=20, other;dur=1' }), { tags: { name: 'r' } });
  assert.deepEqual(state.metrics.get('server_timing_db').samples, [{ value: 4, tags: { name: 'r' } }]);
  assert.deepEqual(state.metrics.get('server_timing_ext_api').samples, [{ value: 20, tags: { name: 'r' } }]);
  // unlisted names still land in the generic metric
  assert.deepEqual(
    state.metrics.get('server_timing').samples.map((s) => s.tags.timing),
    ['db', 'ext-api', 'other']
  );
});

test('custom prefix', () => {
  freshState();
  createServerTimingMetrics(['db'], { prefix: 'svc_' });
  state.initContext = false;
  trackServerTiming(res({ 'Server-Timing': 'db;dur=2' }), { prefix: 'svc_' });
  assert.equal(state.metrics.get('svc_db').samples.length, 1);
});

test('creating metrics outside init context explains what to do', () => {
  freshState();
  state.initContext = false;
  assert.throws(() => createServerTimingMetrics(['brand_new']), /top level of the script/);
});

test('rejects names that collide with the built-in metrics or are invalid', () => {
  freshState();
  assert.throws(() => createServerTimingMetrics(['missing']), /built-in metric/);
  assert.throws(() => createServerTimingMetrics(['invalid']), /built-in metric/);
  assert.throws(() => createServerTimingMetrics(['x'], { prefix: '1' }), /not a valid k6 metric name/);
  assert.throws(() => createServerTimingMetrics('db'), /array/);
});

test('metric names are sanitised', () => {
  assert.equal(metricNameFor('db.read-1'), 'server_timing_db_read_1');
  assert.equal(metricNameFor('a b', 'p_'), 'p_a_b');
});

test('negative durations are not recorded, and are counted as invalid', () => {
  freshState();
  trackServerTiming(res({ 'Server-Timing': 'a;dur=-1, c;dur=3' }));
  assert.deepEqual(state.metrics.get('server_timing').samples.map((s) => s.value), [3]);
  assert.deepEqual(state.metrics.get('server_timing_invalid').samples, [{ value: 1, tags: { timing: 'a' } }]);
});

test('an empty or non-numeric dur is counted as invalid, not recorded as 0', () => {
  freshState();
  trackServerTiming(res({ 'Server-Timing': 'db;dur=, db;dur=4, app;dur=abc, app;dur=0, cache;desc=hit' }), { tags: { name: 'r' } });
  assert.deepEqual(
    state.metrics.get('server_timing').samples.map((s) => [s.tags.timing, s.value]),
    [['db', 4], ['app', 0]]
  );
  assert.deepEqual(state.metrics.get('server_timing_invalid').samples, [
    { value: 1, tags: { name: 'r', timing: 'db' } },
    { value: 1, tags: { name: 'r', timing: 'app' } },
  ]);
  assert.deepEqual(state.metrics.get('server_timing_missing').samples.map((s) => s.value), [0]);
});

test('a repeated name is summed per response by default', () => {
  freshState();
  const { db } = createServerTimingMetrics(['db']);
  db.samples = [];
  state.initContext = false;
  const header = { 'Server-Timing': 'db;dur=1, app;dur=10, db;dur=2, db;dur=3, cache;desc=hit' };
  for (let i = 0; i < 3; i++) trackServerTiming(res(header), { tags: { name: 'r' } });
  const st = state.metrics.get('server_timing').samples;
  assert.deepEqual(st.filter((s) => s.tags.timing === 'db').map((s) => s.value), [6, 6, 6]);
  assert.deepEqual(st.map((s) => s.tags.timing), ['db', 'app', 'db', 'app', 'db', 'app']);
  assert.deepEqual(db.samples.map((s) => s.value), [6, 6, 6]);
});

test('repeated: max and each', () => {
  const header = { 'Server-Timing': ['db;dur=1', 'db;dur=3, db;dur=2', 'db;desc=no-dur'] };
  freshState();
  const entries = trackServerTiming(res(header), { tags: { name: 'r' }, repeated: 'max' });
  assert.equal(entries.length, 4, 'returns every entry as sent');
  assert.deepEqual(state.metrics.get('server_timing').samples.map((s) => s.value), [3]);
  freshState();
  trackServerTiming(res(header), { tags: { name: 'r' }, repeated: 'each' });
  assert.deepEqual(state.metrics.get('server_timing').samples.map((s) => s.value), [1, 3, 2]);
  freshState();
  trackServerTiming(res(header), { tags: { name: 'r' }, repeated: 'sum' });
  assert.deepEqual(state.metrics.get('server_timing').samples.map((s) => s.value), [6]);
});

test('repeated: unknown mode is refused', () => {
  freshState();
  assert.throws(() => trackServerTiming(res({ 'Server-Timing': 'db;dur=1' }), { repeated: 'avg' }), /repeated must be one of sum, max, each/);
});

test('per-name trends with a custom prefix are fed without passing the prefix again', () => {
  freshState();
  const { db } = createServerTimingMetrics(['db', 'ext-api'], { prefix: 'st_' });
  assert.ok(state.metrics.get('st_ext_api'));
  state.initContext = false;
  trackServerTiming(res({ 'Server-Timing': 'db;dur=2, ext-api;dur=7' }), { tags: { name: 'r' } });
  assert.deepEqual(db.samples, [{ value: 2, tags: { name: 'r' } }]);
  assert.deepEqual(state.metrics.get('st_ext_api').samples, [{ value: 7, tags: { name: 'r' } }]);
  // a mismatched prefix passed by an older script is ignored, not a miss
  trackServerTiming(res({ 'Server-Timing': 'db;dur=3' }), { tags: { name: 'r' }, prefix: 'other_' });
  assert.deepEqual(db.samples.map((s) => s.value), [2, 3]);
});
