import test from 'node:test';
import { tempDir } from '../helpers/tmp.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { run, parseCli } from '../../dist/lib/cli.js';
import { buildReport } from '../../dist/lib/report.js';

const fixture = (f: string) => new URL('../fixtures/' + f, import.meta.url).pathname;
const bin = new URL('../../dist/bin/k6-server-timing.js', import.meta.url).pathname;

function capture() {
  let out = '';
  let err = '';
  return {
    io: { stdout: { write: (s: string) => (out += s) }, stderr: { write: (s: string) => (err += s) } },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

type Row = { timing: string; route: string; phase: string; [k: string]: any };
const row = (report: { rows: Row[] }, timing: string, route: string, phase = '(all)') =>
  report.rows.find((r) => r.timing === timing && r.route === route && r.phase === phase);

test('NDJSON report: warm-up excluded by default, exact percentiles', async () => {
  const r = await buildReport(fixture('run.ndjson'));
  const app = row(r, 'app', 'GET /users/:id');
  // seconds 10..59, app = 10 + s % 10: five of each value 10..19
  assert.equal(app.count, 50);
  assert.equal(app.min, 10);
  assert.equal(app.max, 19);
  assert.equal(app.p50, 14.5);
  assert.ok(Math.abs(app.p90 - 18.1) < 1e-9);
  assert.equal(r.samples.excludedByPhase, 78);
  assert.equal(r.samples.malformedLines, 1);
  assert.deepEqual(r.missingHeader, {
    requests: 100,
    missing: 3,
    rate: 0.03,
    byRoute: [
      { route: 'GET /users/:id', requests: 50, missing: 0, rate: 0 },
      { route: 'POST /orders', requests: 50, missing: 3, rate: 0.06 },
    ],
  });
  assert.equal(row(r, 'db', 'POST /orders', 'sustain').count, 28);
  assert.equal(row(r, 'app', 'GET /users/:id', 'warmup'), undefined);
});

test('CSV and NDJSON of the same run give the same rows', async () => {
  const a = await buildReport(fixture('run.ndjson'));
  const b = await buildReport(fixture('run.csv'));
  assert.deepEqual(a.rows, b.rows);
  assert.deepEqual(a.missingHeader, b.missingHeader);
});

test('keeping all phases, and a time-based warm-up instead', async () => {
  const all = await buildReport(fixture('run.ndjson'), { excludePhases: [] });
  assert.equal(row(all, 'app', 'GET /users/:id').count, 60);
  assert.equal(row(all, 'app', 'GET /users/:id', 'warmup').min, 410);
  const timed = await buildReport(fixture('run.ndjson'), { excludePhases: [], warmupMs: 20000 });
  assert.equal(row(timed, 'app', 'GET /users/:id').count, 40);
  assert.equal(row(timed, 'app', 'GET /users/:id', 'ramp-up'), undefined);
});

test('setup() and teardown() samples are not counted', async () => {
  const dir = tempDir();
  const lines = readFileSync(fixture('run.ndjson'), 'utf8').split('\n').slice(0, -2);
  const pt = (t, group) => JSON.stringify({ metric: 'http_req_duration', type: 'Point', data: { time: t, value: 999, tags: { group, name: 'setup-call' } } });
  const file = join(dir, 'with-setup.ndjson');
  writeFileSync(file, [pt('2025-12-31T23:59:00Z', '::setup'), ...lines, pt('2026-01-01T00:01:05Z', '::teardown')].join('\n') + '\n');
  const r = await buildReport(file, { warmupMs: 20000, excludePhases: [] });
  assert.equal(r.samples.excludedSetup, 2);
  assert.ok(!r.rows.some((x) => x.route === 'setup-call'));
  // the warm-up window starts at the first load sample, not at setup()
  assert.equal(row(r, 'app', 'GET /users/:id').count, 40);
});

test('other route tag', async () => {
  const r = await buildReport(fixture('run.ndjson'), { routeTag: 'group' });
  assert.ok(row(r, 'db', '::checkout'));
  assert.ok(row(r, 'db', ''));
});

test('without http_req_duration', async () => {
  const r = await buildReport(fixture('run.ndjson'), { includeTotal: false });
  assert.ok(!r.rows.some((x) => x.timing === 'http_req_duration'));
});

test('run writes Markdown to stdout and JSON to a file', async () => {
  const dir = tempDir();
  const c = capture();
  const code = await run(['report', fixture('run.ndjson'), '--json', join(dir, 'r.json')], c.io);
  assert.equal(code, 0, c.err);
  assert.match(c.out, /^# Server-Timing report/);
  assert.match(c.out, /\| GET \/users\/:id \| app \| 50 \| 14\.50 \| 18\.10 \|/);
  assert.match(c.out, /\| POST \/orders \| db \| sustain \| 28 \|/);
  assert.match(c.out, /Responses without Server-Timing: 3\.00% \(3 of 100\)/);
  const json = JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8'));
  assert.equal(json.tool, 'k6-server-timing');
  assert.equal(json.rows.length, 24);
});

test('--md writes to a file instead of stdout', async () => {
  const dir = tempDir();
  const c = capture();
  assert.equal(await run(['report', fixture('run.csv'), '--md', join(dir, 'r.md'), '--exclude-phase', 'none'], c.io), 0);
  assert.equal(c.out, '');
  assert.match(readFileSync(join(dir, 'r.md'), 'utf8'), /\| GET \/users\/:id \| app \| warmup \| 10 \|/);
});

test('argument errors exit 2 with usage, file errors exit 1', async () => {
  for (const args of [[], ['nope'], ['report'], ['report', 'a', 'b'], ['report', 'a', '--warmup', 'later'], ['report', 'a', '--format', 'xml']]) {
    const c = capture();
    assert.equal(await run(args, c.io), 2, args.join(' '));
    assert.match(c.err, /Usage: k6-server-timing report/);
  }
  const c = capture();
  assert.equal(await run(['report', '/no/such/file.json'], c.io), 1);
  assert.match(c.err, /no such file: \/no\/such\/file\.json/);
});

test('parseCli splits comma lists of phases', () => {
  assert.deepEqual(parseCli(['report', 'x', '--exclude-phase', 'warmup,ramp-up', '--exclude-phase', 'ramp-down']).report.excludePhases, [
    'warmup',
    'ramp-up',
    'ramp-down',
  ]);
});

test('the bin runs as a process', () => {
  const out = execFileSync(process.execPath, [bin, 'report', fixture('run.csv')], { encoding: 'utf8' });
  assert.match(out, /## By phase/);
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--exclude-phase/);
});

test('routes past --max-routes are folded into (other) with a warning', async () => {
  const r = await buildReport(fixture('run.ndjson'), { maxRoutes: 1 });
  assert.ok(row(r, 'db', 'GET /users/:id'));
  assert.equal(row(r, 'db', 'POST /orders'), undefined);
  const other = row(r, 'db', '(other)');
  assert.equal(other.count, 47);
  assert.ok(r.missingHeader.byRoute.some((m) => m.route === '(other)' && m.missing === 3));
  assert.ok(r.samples.foldedRoutes > 0);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /more than 1 distinct values of the "name" tag/);

  const c = capture();
  assert.equal(await run(['report', fixture('run.ndjson'), '--max-routes', '1'], c.io), 0);
  assert.match(c.err, /warning: more than 1 distinct values/);
  assert.match(c.out, /> Warning: more than 1 distinct/);
  assert.match(c.out, /\| \(other\) \| db \| 47 \|/);

  const quiet = await buildReport(fixture('run.ndjson'));
  assert.deepEqual(quiet.warnings, []);
  assert.equal(quiet.options.maxRoutes, 1000);
});

test('--max-routes must be a positive whole number', () => {
  for (const bad of ['0', '1.5', 'many']) {
    assert.throws(() => parseCli(['report', 'x.json', '--max-routes', bad]), /--max-routes must be/);
    assert.throws(() => parseCli(['report', 'x.json', '--max-routes=-' + bad]), /--max-routes must be/);
  }
  assert.equal(parseCli(['report', 'x.json', '--max-routes', '5']).report.maxRoutes, 5);
});

test('a truncated gzip input still gives a report, with a truncated input warning', async () => {
  const r = await buildReport(fixture('run.truncated.ndjson.gz'), { excludePhases: [] });
  assert.equal(r.samples.truncatedInput, true);
  assert.ok(r.rows.some((x) => x.timing === 'db' && x.route === 'GET /users/:id' && x.count > 0));
  assert.match(r.warnings[0], /^truncated input/);

  const c = capture();
  assert.equal(await run(['report', fixture('run.truncated.ndjson.gz'), '--exclude-phase', 'none'], c.io), 0);
  assert.match(c.err, /warning: truncated input/);
  assert.match(c.out, /> Warning: truncated input/);
  assert.match(c.out, /\| GET \/users\/:id \| db \|/);
});
