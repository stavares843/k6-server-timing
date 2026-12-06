import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServerTimingMetrics,
  serverTimingThresholds,
  withServerTimingSummary,
  parseMetricKey,
  serverTimingSummaryRows,
  serverTimingTextSummary,
} from '../../k6/index.js';

const trend = (p50: number, count = 10) => ({
  type: 'trend',
  contains: 'time',
  values: { 'p(50)': p50, 'p(90)': p50 * 2, 'p(95)': p50 * 3, 'p(99)': p50 * 4, max: p50 * 5, med: p50, count },
});

test('thresholds create submetrics per name, route and group', () => {
  assert.deepEqual(serverTimingThresholds({ names: ['db'], routes: ['GET /a'], groups: ['::checkout'] }), {
    'server_timing{timing:db}': [],
    'server_timing{timing:db,name:GET /a}': [],
    'server_timing{timing:db,group:::checkout}': [],
  });
});

test('withServerTimingSummary keeps user thresholds and stats', () => {
  const out = withServerTimingSummary(
    { vus: 2, thresholds: { 'server_timing{timing:db}': ['p(95)<50'] }, summaryTrendStats: ['avg', 'p(99.9)'] },
    { names: ['db', 'app'] }
  );
  assert.equal(out.vus, 2);
  assert.deepEqual(out.thresholds['server_timing{timing:db}'], ['p(95)<50']);
  assert.deepEqual(out.thresholds['server_timing{timing:app}'], []);
  assert.deepEqual(out.summaryTrendStats, ['avg', 'p(99.9)', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'count']);
});

test('parseMetricKey', () => {
  assert.deepEqual(parseMetricKey('server_timing{timing:db,group:::g}'), {
    base: 'server_timing',
    tags: { timing: 'db', group: '::g' },
  });
  assert.deepEqual(parseMetricKey('http_reqs'), { base: 'http_reqs', tags: {} });
});

const data = {
  metrics: {
    server_timing: trend(99),
    'server_timing{timing:db}': trend(2),
    'server_timing{timing:db,name:GET /a}': trend(3),
    'server_timing{timing:app,group:}': trend(10),
    server_timing_db: trend(2.5),
    server_timing_cache: trend(1),
    'server_timing_cache{name:GET /a}': trend(1.5),
    server_timing_missing: { type: 'rate', values: { rate: 0.125, passes: 1, fails: 7 } },
    http_req_duration: trend(50),
  },
};

test('summary rows: generic submetrics win over per-name duplicates', () => {
  const rows = serverTimingSummaryRows(data);
  assert.deepEqual(
    rows.map((r) => [r.timing, r.group, r.name, r.p50]),
    [
      ['app', '', '(all)', 10],
      ['cache', '(all)', '(all)', 1],
      ['cache', '(all)', 'GET /a', 1.5],
      ['db', '(all)', '(all)', 2],
      ['db', '(all)', 'GET /a', 3],
    ]
  );
});

test('text summary', () => {
  const text = serverTimingTextSummary(data);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[0], 'Server-Timing (ms)');
  assert.match(lines[1], /^ {2}timing\s+group\s+name\s+count\s+p50\s+p90\s+p95\s+p99\s+max$/);
  assert.match(lines[2], /^ {2}app\s+\(root\)\s+\(all\)\s+10\s+10\.00\s+20\.00\s+30\.00\s+40\.00\s+50\.00$/);
  assert.match(text, /db\s+\(all\)\s+GET \/a\s+10\s+3\.00/);
  assert.match(lines.at(-1), /responses without Server-Timing: 12\.50%/);
});

test('text summary with no samples says what to do', () => {
  assert.match(serverTimingTextSummary({ metrics: {} }), /no server_timing samples/);
});

test('rows without samples are left out, sanitised per-name duplicates merge', () => {
  const rows = serverTimingSummaryRows({
    metrics: {
      'server_timing{timing:ext-api}': trend(4),
      server_timing_ext_api: trend(4),
      'server_timing{timing:ext-api,name:GET /a}': { type: 'trend', values: { count: 0, 'p(50)': 0 } },
    },
  });
  assert.deepEqual(rows.map((r) => [r.timing, r.name]), [['ext-api', '(all)']]);
});

test('summary rows find per-name trends made with a custom prefix, under their listed name', () => {
  createServerTimingMetrics(['db', 'ext-api'], { prefix: 'st_' });
  const rows = serverTimingSummaryRows({
    metrics: {
      st_db: trend(2),
      'st_db{name:GET /a}': trend(3),
      st_ext_api: trend(5),
      server_timing_invalid: { type: 'counter', values: { count: 4, rate: 1 } },
    },
  });
  assert.deepEqual(
    rows.map((r) => [r.timing, r.name, r.p50]),
    [
      ['db', '(all)', 2],
      ['db', 'GET /a', 3],
      ['ext-api', '(all)', 5],
    ]
  );
});
