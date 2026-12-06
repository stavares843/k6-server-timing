// Runs real k6 against a local server that sends Server-Timing with random
// durations, then checks the recorded metrics, the handleSummary table and the
// CLI report. Skipped when no k6 binary is found (set K6_BIN to point at one).
// With REQUIRE_K6=1 (CI), a missing binary fails instead of skipping.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport } from '../../dist/lib/report.js';
import { readSamples } from '../../dist/lib/read.js';

function findK6() {
  const candidates = [process.env.K6_BIN, 'k6'].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}

const K6 = findK6();
if (!K6 && process.env.REQUIRE_K6) throw new Error('REQUIRE_K6 is set but no k6 binary was found');
const skip = K6 ? false : 'k6 binary not found (install k6 or set K6_BIN)';

const here = (p: string) => new URL(p, import.meta.url).pathname;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function startServer() {
  const emitted = new Map(); // timing -> values sent
  const emit = (name: string, value: number) => {
    if (!emitted.has(name)) emitted.set(name, []);
    emitted.get(name).push(value);
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/health') {
        res.setHeader('Server-Timing', 'app;dur=1, db;dur=1');
      } else if (req.url.startsWith('/users/')) {
        const app = round3(5 + Math.random() * 40);
        const db = round3(1 + Math.random() * 10);
        emit('app', app);
        emit('db', db);
        // two header lines: k6 joins them with ", "
        res.setHeader('Server-Timing', [`app;dur=${app}`, `db;dur=${db};desc="Primary, \\"replica\\""`, 'cache;desc=hit']);
      } else if (req.url.startsWith('/search?mode=')) {
        // one name sent three times, across two header lines
        const mode = req.url.slice('/search?mode='.length);
        const q = [1, 2, 3].map(() => round3(1 + Math.random() * 5));
        if (mode === 'each') q.forEach((v) => emit('q', v));
        else if (mode === 'max') emit('q', Math.max(...q));
        else emit('q', round3(q[0] + q[1] + q[2]));
        res.setHeader('Server-Timing', [`q;dur=${q[0]}, app;dur=1`, `q;dur=${q[1]}, q;dur=${q[2]}, bad;dur=`]);
      } else if (req.url === '/orders') {
        const app = round3(20 + Math.random() * 60);
        const api = round3(10 + Math.random() * 30);
        emit('app', app);
        emit('ext-api', api);
        res.setHeader('Server-Timing', `app;DUR=${app}, ext-api;dur=${api};desc=payments`);
      }
      res.end('ok');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, emitted, base: `http://127.0.0.1:${server.address().port}` })));
}

function runK6(args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(K6, args, { env: { ...process.env, K6_NO_USAGE_REPORT: 'true', ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function points(file: string, metric: string) {
  const out: any[] = [];
  await readSamples(file, { metrics: [metric] }, (s) => out.push(s));
  return out;
}

test('real k6 run: metrics, summary and CLI report agree', { skip, timeout: 120000 }, async (t) => {
  const { server, emitted, base } = await startServer();
  const dir = mkdtempSync(join(tmpdir(), 'k6st-int-'));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const json = join(dir, 'out.json');
  const csv = join(dir, 'out.csv');
  const summaryJson = join(dir, 'summary.json');
  const summaryTxt = join(dir, 'summary.txt');

  const r = await runK6(['run', '--quiet', '--out', `json=${json}`, '--out', `csv=${csv}`, here('./k6/load.js')], {
    BASE_URL: base,
    SUMMARY_JSON: summaryJson,
    SUMMARY_TXT: summaryTxt,
  });
  assert.equal(r.code, 0, r.out);

  // 1. every duration the server sent was recorded once, with its timing tag
  const st = await points(json, 'server_timing');
  const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
  for (const [name, values] of emitted) {
    if (name === 'q') continue; // 1b
    // /search also sends app;dur=1, which the server does not log
    const got = st.filter((s) => s.tags.timing === name && !s.tags.name.startsWith('GET /search')).map((s) => s.value).sort((a, b) => a - b);
    assert.deepEqual(got, [...values].sort((a, b) => a - b), `timing ${name}`);
  }
  assert.deepEqual([...new Set(st.map((s) => s.tags.timing))].sort(), ['app', 'db', 'ext-api', 'q']);
  assert.ok(emitted.get('db').length >= 10, 'enough iterations ran');

  // 1b. a name repeated in one response: summed by default, or max, or each
  const q = st.filter((s) => s.tags.timing === 'q').map((s) => s.value).sort((a, b) => a - b);
  assert.ok(near(q, [...emitted.get('q')].sort((a, b) => a - b)), 'q values');
  const reqs = (await points(json, 'http_reqs')).filter((s) => s.tags.name === 'GET /search sum').length;
  const count = (mode) => st.filter((s) => s.tags.timing === 'q' && s.tags.name === `GET /search ${mode}`).length;
  assert.ok(reqs > 0);
  assert.equal(count('sum'), reqs, 'one q sample per request when summed');
  assert.equal(count('max'), reqs, 'one q sample per request with max');
  assert.equal(count('each'), 3 * reqs, 'one q sample per entry with each');
  assert.ok(!st.some((s) => s.tags.timing === 'bad'), 'an empty dur is not recorded as 0');
  const invalid = await points(json, 'server_timing_invalid');
  assert.equal(invalid.length, 3 * reqs);
  assert.ok(invalid.every((s) => s.tags.timing === 'bad' && s.value === 1));
  const searchApp = st.filter((s) => s.tags.timing === 'app' && s.tags.name.startsWith('GET /search'));
  assert.ok(searchApp.length === 3 * reqs && searchApp.every((s) => s.value === 1));

  // 2. tags: route names, the group, and the phases from the stages
  const orders = st.filter((s) => s.tags.name === 'POST /orders');
  assert.ok(orders.length > 0 && orders.every((s) => s.tags.group === '::checkout'));
  const phases = new Set(st.map((s) => s.tags.phase));
  assert.ok(phases.has('warmup') && phases.has('sustain'), [...phases].join(','));
  for (const p of phases) assert.ok(['warmup', 'sustain', 'ramp-down'].includes(p), p);
  const http = await points(json, 'http_req_duration');
  assert.ok(http.filter((s) => s.tags.name === 'GET /users/:id').every((s) => s.tags.phase), 'VU phase tag reaches http_req_duration');

  // 3. missing header rate: one request in six has none
  const missing = await points(json, 'server_timing_missing');
  assert.ok(missing.filter((s) => s.tags.name === 'GET /plain').every((s) => s.value === 1));
  assert.ok(missing.filter((s) => s.tags.name !== 'GET /plain').every((s) => s.value === 0));
  const summary = JSON.parse(readFileSync(summaryJson, 'utf8'));
  assert.ok(Math.abs(summary.metrics.server_timing_missing.values.rate - 1 / 6) < 1e-9);

  // 4. per-name metrics exist and match the generic one
  assert.equal(summary.metrics.server_timing_ext_api.values.count, emitted.get('ext-api').length);
  assert.equal(summary.metrics['server_timing{timing:db}'].values.count, emitted.get('db').length);

  // 5. CLI percentiles equal k6's own for the same samples
  assert.equal(summary.metrics['server_timing{timing:app}'].values.count, st.filter((s) => s.tags.timing === 'app').length);
  const all = await buildReport(json, { excludePhases: [] });
  const cases = [
    ['db', 'GET /users/:id', 'server_timing{timing:db,name:GET /users/:id}'],
    ['app', 'POST /orders', 'server_timing{timing:app,name:POST /orders}'],
    ['ext-api', 'POST /orders', 'server_timing{timing:ext-api,name:POST /orders}'],
  ];
  for (const [timing, route, key] of cases) {
    const k6v = summary.metrics[key].values;
    const row = all.rows.find((x) => x.timing === timing && x.route === route && x.phase === '(all)');
    assert.equal(row.count, k6v.count, key);
    for (const [ours, theirs] of [['p50', 'p(50)'], ['p90', 'p(90)'], ['p95', 'p(95)'], ['p99', 'p(99)'], ['max', 'max']]) {
      assert.ok(Math.abs(row[ours] - k6v[theirs]) < 1e-6, `${key} ${theirs}: cli ${row[ours]} k6 ${k6v[theirs]}`);
    }
  }

  // 6. CSV output gives the same report as NDJSON; warm-up is left out by default
  const fromJson = await buildReport(json);
  const fromCsv = await buildReport(csv);
  const strip = (rows) => rows.map((x) => [x.timing, x.route, x.phase, x.count, round3(x.p95)]);
  assert.deepEqual(strip(fromCsv.rows.filter((x) => x.timing !== 'http_req_duration')), strip(fromJson.rows.filter((x) => x.timing !== 'http_req_duration')));
  assert.ok(!fromJson.rows.some((x) => x.phase === 'warmup'));
  const dbAll = fromJson.rows.find((x) => x.timing === 'db' && x.route === 'GET /users/:id' && x.phase === '(all)');
  assert.equal(dbAll.count, st.filter((s) => s.tags.timing === 'db' && s.tags.phase !== 'warmup').length);
  assert.ok(Math.abs(fromJson.missingHeader.rate - 1 / 6) < 0.05);

  // 7. the handleSummary table
  const text = readFileSync(summaryTxt, 'utf8');
  assert.match(text, /^Server-Timing \(ms\)/);
  assert.match(text, /\n {2}db\s+\(all\)\s+GET \/users\/:id\s+\d+/);
  assert.match(text, /\n {2}ext-api\s+::checkout\s+\(all\)\s+\d+/);
  assert.match(text, /responses without Server-Timing: 16\.67%/);
});

test('requireServerTiming aborts the run from setup()', { skip, timeout: 60000 }, async (t) => {
  const { server, base } = await startServer();
  t.after(() => server.close());
  const missing = await runK6(['run', '--quiet', here('./k6/abort.js')], { BASE_URL: base, CHECK_PATH: '/plain' });
  assert.equal(missing.code, 108, missing.out); // k6 exit code for test.abort()
  assert.match(missing.out, /GET http:\/\/127\.0\.0\.1:\d+\/plain \(HTTP 200\) returned no Server-Timing header/);

  const partial = await runK6(['run', '--quiet', here('./k6/abort.js')], { BASE_URL: base, CHECK_PATH: '/orders' });
  assert.equal(partial.code, 108, partial.out);
  assert.match(partial.out, /without db\. Expected: app, db\./);

  const ok = await runK6(['run', '--quiet', here('./k6/abort.js')], { BASE_URL: base, CHECK_PATH: '/health' });
  assert.equal(ok.code, 0, ok.out);
});
