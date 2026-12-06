// Regenerates tests/fixtures/run.ndjson and run.csv: the same 60-second run
// written in k6's `--out json` and `--out csv` formats, and
// run.truncated.ndjson.gz: the first 200 NDJSON lines gzipped and cut off at
// 60% of the compressed size, like a k6 run killed while writing .gz output.
//   node --import tsx tests/helpers/make-fixtures.ts
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const START = Date.parse('2026-01-01T00:00:00Z');
const phaseAt = (s: number) => (s < 10 ? 'warmup' : s < 20 ? 'ramp-up' : s < 50 ? 'sustain' : 'ramp-down');
const routes = [
  { name: 'GET /users/:id', group: '', app: (i: number) => 10 + (i % 10), db: (i: number) => 2 + (i % 5) },
  { name: 'POST /orders', group: '::checkout', app: (i: number) => 50 + (i % 20), db: (i: number) => 20 + (i % 10) },
];

type Sample = { metric: string; t: number; value: number; tags: Record<string, string> };
const samples: Sample[] = [];
for (let s = 0; s < 60; s++) {
  for (const r of routes) {
    const t = START + s * 1000 + (r.group ? 500 : 0);
    const phase = phaseAt(s);
    const base = { name: r.name, group: r.group, scenario: 'default', phase };
    const warm = phase === 'warmup' ? 400 : 0;
    // every 15th second the orders route answers without the header
    const missing = r.group && s % 15 === 7;
    const app = r.app(s) + warm;
    const db = r.db(s) + warm / 4;
    samples.push({ metric: 'http_req_duration', t, value: app + 5, tags: { ...base, method: r.group ? 'POST' : 'GET', status: '200' } });
    samples.push({ metric: 'server_timing_missing', t, value: missing ? 1 : 0, tags: base });
    if (missing) continue;
    samples.push({ metric: 'server_timing', t, value: app, tags: { ...base, timing: 'app' } });
    samples.push({ metric: 'server_timing', t, value: db, tags: { ...base, timing: 'db' } });
    samples.push({ metric: 'server_timing_db', t, value: db, tags: base });
  }
  samples.push({ metric: 'vus', t: START + s * 1000, value: 5, tags: {} });
}

const iso = (t: number) => new Date(t).toISOString().replace('Z', '123+00:00').replace('.000123', '.000123');
const metricDefs = ['http_req_duration', 'server_timing', 'server_timing_db', 'server_timing_missing', 'vus'];
const json: string[] = [];
for (const m of metricDefs) {
  json.push(JSON.stringify({ type: 'Metric', data: { name: m, type: m === 'vus' ? 'gauge' : m.endsWith('missing') ? 'rate' : 'trend', contains: 'time', thresholds: [], submetrics: null }, metric: m }));
}
for (const s of samples) {
  json.push(JSON.stringify({ metric: s.metric, type: 'Point', data: { time: iso(s.t), value: s.value, tags: s.tags } }));
}
json.push('{"metric":"server_timing","type":"Point","data":{"time":"2026-01'); // run cut off mid-write
writeFileSync(new URL('../fixtures/run.ndjson', import.meta.url), json.join('\n') + '\n');
const gz = gzipSync(json.slice(0, 200).join('\n') + '\n');
writeFileSync(new URL('../fixtures/run.truncated.ndjson.gz', import.meta.url), gz.subarray(0, Math.floor(gz.length * 0.6)));

const cols = ['metric_name', 'timestamp', 'metric_value', 'check', 'error', 'error_code', 'expected_response', 'group', 'method', 'name', 'proto', 'scenario', 'service', 'status', 'subproto', 'tls_version', 'url', 'extra_tags', 'metadata'];
const csvQuote = (v: string) => (/[",]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
const csv = [cols.join(',')];
for (const s of samples) {
  const known = new Set(cols);
  const extra = Object.entries(s.tags).filter(([k]) => !known.has(k)).map(([k, v]) => `${k}=${v}`).join('&');
  const row = cols.map((c) => {
    if (c === 'metric_name') return s.metric;
    if (c === 'timestamp') return String(Math.floor(s.t / 1000));
    if (c === 'metric_value') return s.value.toFixed(6);
    if (c === 'extra_tags') return extra;
    if (c === 'metadata') return '';
    return s.tags[c] === undefined ? '' : s.tags[c];
  });
  csv.push(row.map(csvQuote).join(','));
}
writeFileSync(new URL('../fixtures/run.csv', import.meta.url), csv.join('\n') + '\n');
