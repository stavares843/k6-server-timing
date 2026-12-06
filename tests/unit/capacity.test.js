import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCapacity, capacityAt, capacityCollector, renderCapacity } from '../../lib/capacity.js';
import { buildReport } from '../../lib/report.js';
import { run } from '../../lib/cli.js';

const fixture = (f) => new URL('../fixtures/' + f, import.meta.url).pathname;
const T0 = Date.parse('2026-01-01T00:00:00Z');

test('loadCapacity reads mixed timestamps, sorts, and takes the label from the header', async () => {
  const cap = await loadCapacity(fixture('capacity.csv'));
  assert.equal(cap.label, 'instances');
  assert.deepEqual(cap.points, [
    { time: T0 + 5000, value: '2' },
    { time: T0 + 30000, value: '4' },
    { time: T0 + 40000, value: '3' },
  ]);
});

test('loadCapacity without a header, and bad rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  writeFileSync(join(dir, 'a.csv'), `${T0},1\n# comment\n\n${T0 + 1000},2\n`);
  const a = await loadCapacity(join(dir, 'a.csv'));
  assert.equal(a.label, 'capacity');
  assert.equal(a.points.length, 2);
  writeFileSync(join(dir, 'b.csv'), `${T0},1\nlater,2\n`);
  await assert.rejects(loadCapacity(join(dir, 'b.csv')), /b\.csv:2: cannot read timestamp "later"/);
  writeFileSync(join(dir, 'c.csv'), `${T0},\n`);
  await assert.rejects(loadCapacity(join(dir, 'c.csv')), /missing value/);
  writeFileSync(join(dir, 'd.csv'), 'timestamp,value\n');
  await assert.rejects(loadCapacity(join(dir, 'd.csv')), /no capacity rows/);
});

test('capacityAt is an as-of join', () => {
  const pts = [
    { time: 10, value: 'a' },
    { time: 20, value: 'b' },
    { time: 30, value: 'c' },
  ];
  assert.equal(capacityAt(pts, 9), null);
  assert.equal(capacityAt(pts, 10), 'a');
  assert.equal(capacityAt(pts, 19.9), 'a');
  assert.equal(capacityAt(pts, 20), 'b');
  assert.equal(capacityAt(pts, 1e12), 'c');
});

test('report joined with capacity: counts per level follow the time windows', async () => {
  const collector = capacityCollector(await loadCapacity(fixture('capacity.csv')));
  await buildReport(fixture('run.ndjson'), { onKeptSample: collector.onKeptSample });
  const cap = collector.result();
  const total = (lvl) => cap.rows.find((r) => r.timing === 'http_req_duration' && r.capacity === lvl).count;
  // warm-up (0-9s) is excluded; 10-29s -> 2, 30-39s -> 4, 40-59s -> 3, two requests a second
  assert.equal(total('2'), 40);
  assert.equal(total('4'), 20);
  assert.equal(total('3'), 40);
  assert.equal(cap.unmatchedSamples, 0);
  assert.deepEqual(
    cap.rows.filter((r) => r.timing === 'db').map((r) => r.capacity),
    ['2', '3', '4']
  );
  assert.match(renderCapacity(cap), /\| db \| 4 \| 19 \|/);
});

test('samples before the first capacity point are counted as unmatched', async () => {
  const collector = capacityCollector({ label: 'pods', points: [{ time: T0 + 55000, value: '9' }] });
  await buildReport(fixture('run.ndjson'), { excludePhases: [], onKeptSample: collector.onKeptSample });
  const cap = collector.result();
  assert.equal(cap.rows.find((r) => r.timing === 'http_req_duration').count, 10);
  assert.ok(cap.unmatchedSamples > 0);
  assert.match(renderCapacity(cap), /came before the first point/);
});

test('--capacity through the CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  let out = '';
  const code = await run(['report', fixture('run.csv'), '--capacity', fixture('capacity.csv'), '--json', join(dir, 'r.json')], {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => assert.fail(s) },
  });
  assert.equal(code, 0);
  assert.match(out, /## By instances/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')).capacity.label, 'instances');
});

test('loadCapacity: header after comments, numeric levels, zone-less timestamps as UTC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  writeFileSync(
    join(dir, 'e.csv'),
    ['# exported from the autoscaler', '', 'time,pods', '2026-01-01 00:00:10,3', '2026-01-01T00:00:20Z,3.0', `${(T0 + 30000) / 1000},03`, `${T0 + 40000},large`].join('\n') + '\n'
  );
  const cap = await loadCapacity(join(dir, 'e.csv'));
  assert.equal(cap.label, 'pods');
  assert.deepEqual(cap.points, [
    { time: T0 + 10000, value: '3' },
    { time: T0 + 20000, value: '3' },
    { time: T0 + 30000, value: '3' },
    { time: T0 + 40000, value: 'large' },
  ]);
  // a header-like line after the first row is still an error
  writeFileSync(join(dir, 'f.csv'), `${T0},1\ntime,pods\n`);
  await assert.rejects(loadCapacity(join(dir, 'f.csv')), /f\.csv:2: cannot read timestamp "time"/);
});

test('3 and 3.0 are one capacity level in the report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  writeFileSync(join(dir, 'g.csv'), `timestamp,pods\n${T0},3\n${T0 + 30000},3.0\n`);
  const collector = capacityCollector(await loadCapacity(join(dir, 'g.csv')));
  await buildReport(fixture('run.ndjson'), { excludePhases: [], onKeptSample: collector.onKeptSample });
  const levels = collector.result().rows.filter((r) => r.timing === 'db').map((r) => r.capacity);
  assert.deepEqual(levels, ['3']);
});
