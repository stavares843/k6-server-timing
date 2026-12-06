import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseTimestamp, parseCsvLine, parseExtraTags, readSamples, csvRowReader } from '../../lib/read.js';

const fixture = (f) => new URL('../fixtures/' + f, import.meta.url).pathname;

test('parseTimestamp: RFC 3339 with micro and nanoseconds and offsets', () => {
  assert.equal(parseTimestamp('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(parseTimestamp('2026-01-01T00:00:00.123456789Z'), Date.parse('2026-01-01T00:00:00Z') + 123.456789);
  assert.equal(parseTimestamp('2026-01-01T01:00:00.5+01:00'), Date.parse('2026-01-01T00:00:00Z') + 500);
  assert.equal(parseTimestamp('2026-01-01T00:00:00-0230'), Date.parse('2026-01-01T02:30:00Z'));
  assert.ok(Number.isNaN(parseTimestamp('yesterday')));
  assert.ok(Number.isNaN(parseTimestamp('')));
});

test('parseTimestamp: numbers by magnitude', () => {
  const ms = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseTimestamp(ms / 1000), ms);
  assert.equal(parseTimestamp(String(ms / 1000)), ms);
  assert.equal(parseTimestamp(ms), ms);
  assert.equal(parseTimestamp(ms * 1000), ms);
  assert.equal(parseTimestamp(String(BigInt(ms) * 1000000n)), ms);
});

test('parseCsvLine handles quotes, escaped quotes and empty fields', () => {
  assert.deepEqual(parseCsvLine('a,"b,c","say ""hi""",,e'), ['a', 'b,c', 'say "hi"', '', 'e']);
  assert.deepEqual(parseCsvLine(''), ['']);
});

test('parseExtraTags', () => {
  assert.deepEqual(parseExtraTags('timing=db&phase=sustain&flag&x=a=b'), {
    timing: 'db',
    phase: 'sustain',
    flag: '',
    x: 'a=b',
  });
  assert.deepEqual(parseExtraTags(''), {});
});

test('csv header must be a k6 header', () => {
  assert.throws(() => csvRowReader('a,b,c'), /not a k6 csv file/);
});

async function collect(path, metrics) {
  const out = [];
  const stats = await readSamples(path, { metrics }, (s) => out.push(s));
  return { out, stats };
}

const canon = (list) =>
  list
    .map((s) => {
      const tags = { ...s.tags };
      if (tags.group === '') delete tags.group; // csv leaves an empty column out
      return JSON.stringify([s.metric, Math.floor(s.time / 1000), s.value, Object.entries(tags).sort()]);
    })
    .sort();

test('NDJSON and CSV fixtures yield the same samples', async () => {
  const json = await collect(fixture('run.ndjson'), ['server_timing', 'server_timing_missing']);
  const csv = await collect(fixture('run.csv'), ['server_timing', 'server_timing_missing']);
  assert.equal(json.stats.format, 'json');
  assert.equal(csv.stats.format, 'csv');
  assert.equal(json.stats.malformed, 1); // the truncated last line
  assert.equal(csv.stats.malformed, 0);
  assert.equal(json.out.length, 120 + 2 * 116);
  assert.deepEqual(canon(json.out), canon(csv.out));
  const first = json.out.find((s) => s.metric === 'server_timing');
  assert.deepEqual(first.tags, { name: 'GET /users/:id', group: '', scenario: 'default', phase: 'warmup', timing: 'app' });
});

test('reads gzip output and keeps every metric when none are named', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  const gz = join(dir, 'out.json.gz');
  writeFileSync(gz, gzipSync(readFileSync(fixture('run.ndjson'))));
  const { out } = await collect(gz);
  assert.ok(out.some((s) => s.metric === 'vus'));
  assert.ok(out.some((s) => s.metric === 'http_req_duration'));
});

test('a truncated gzip file yields the lines before the cut, flagged as truncated', async () => {
  const { out, stats } = await collect(fixture('run.truncated.ndjson.gz'));
  assert.ok(stats.truncated, 'truncated is set');
  assert.match(stats.truncated, /unexpected end of file/);
  assert.ok(out.length > 50, `kept ${out.length} samples`);
  // every kept sample is a whole line from the start of the run
  assert.ok(out.every((s) => Number.isFinite(s.value) && s.time >= Date.parse('2026-01-01T00:00:00Z')));
  const intact = await collect(fixture('run.ndjson'));
  assert.equal(intact.stats.truncated, null);
});

test('a gzip header with nothing after it is truncated, not fatal; other errors still throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  const gz = join(dir, 'empty.json.gz');
  writeFileSync(gz, gzipSync('{"type":"Point"}\n').subarray(0, 4));
  const { out, stats } = await collect(gz);
  assert.equal(out.length, 0);
  assert.ok(stats.truncated);
  await assert.rejects(readSamples(join(dir, 'nope.gz'), {}, () => {}), /ENOENT/);
});

test('lines that are not {...} count as malformed even when no wanted metric is named', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  const file = join(dir, 'bad.json');
  const point = (m, v) => JSON.stringify({ metric: m, type: 'Point', data: { time: '2026-01-01T00:00:00Z', value: v, tags: {} } });
  writeFileSync(file, [point('server_timing', 1), '{"metric":"vus","type":"Po', 'garbage', point('vus', 2), '{not json}', point('server_timing', 3)].join('\n') + '\n');
  const { out, stats } = await collect(file, ['server_timing']);
  assert.deepEqual(out.map((s) => s.value), [1, 3]);
  // the two cut or garbled lines; "{not json}" has the shape and no wanted metric, so it is skipped
  assert.equal(stats.malformed, 2);
});
