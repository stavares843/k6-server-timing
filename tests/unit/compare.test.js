import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport } from '../../lib/report.js';
import { compareReports, renderComparison, loadBaseline } from '../../lib/compare.js';
import { run } from '../../lib/cli.js';

const fixture = (f) => new URL('../fixtures/' + f, import.meta.url).pathname;

async function makeBaseline() {
  const base = structuredClone(await buildReport(fixture('run.ndjson')));
  const db = base.rows.find((r) => r.timing === 'db' && r.route === 'POST /orders' && r.phase === '(all)');
  db.p95 = 20; // current is 29: +9, +45%
  db.p50 = 0; // a zero baseline has no percentage
  base.rows = base.rows.filter((r) => !(r.timing === 'app' && r.route === 'GET /users/:id' && r.phase === '(all)'));
  base.rows.push({ timing: 'cache', route: 'GET /users/:id', phase: '(all)', count: 5, p50: 1, p90: 1, p95: 1, p99: 1, max: 1 });
  base.missingHeader.rate = 0.01;
  return base;
}

test('compareReports matches rows and computes deltas', async () => {
  const current = await buildReport(fixture('run.ndjson'));
  const cmp = compareReports(current, await makeBaseline());
  const find = (t, r) => cmp.rows.find((x) => x.timing === t && x.route === r && x.phase === '(all)');
  const db = find('db', 'POST /orders');
  assert.equal(db.status, 'both');
  assert.equal(db.delta_p95, 9);
  assert.equal(db.pct_p95, 45);
  assert.equal(db.delta_p50, 25);
  assert.equal(db.pct_p50, null);
  assert.equal(find('app', 'GET /users/:id').status, 'new');
  assert.equal(find('cache', 'GET /users/:id').status, 'removed');
  assert.equal(find('http_req_duration', 'POST /orders').delta_p99, 0);
  assert.deepEqual(cmp.warnings, []);
  assert.deepEqual(cmp.missingHeaderRate, { base: 0.01, current: 0.03 });
});

test('comparison warns when the runs were reported differently', async () => {
  const current = await buildReport(fixture('run.ndjson'), { excludePhases: [], routeTag: 'group' });
  const cmp = compareReports(current, await makeBaseline());
  assert.equal(cmp.warnings.length, 2);
  assert.match(renderComparison(cmp), /> Note: routeTag differs/);
});

test('renderComparison', async () => {
  const text = renderComparison(compareReports(await buildReport(fixture('run.ndjson')), { ...(await makeBaseline()), file: 'base.json' }));
  assert.match(text, /## Compared with `base\.json`/);
  assert.match(text, /\| POST \/orders \| db \| 47 \| 25\.00 \| \+25\.00 \| 29\.00 \| \+9\.00 \(\+45\.0%\) \|/);
  assert.match(text, /\| GET \/users\/:id \| app \| 50 \| 14\.50 \| new \|/);
  assert.match(text, /\| GET \/users\/:id \| cache \| - \| - \| removed \|/);
  assert.match(text, /1\.00% before, 3\.00% now/);
});

test('--compare through the CLI, into Markdown and JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify(await makeBaseline()));
  let out = '';
  const io = { stdout: { write: (s) => (out += s) }, stderr: { write: (s) => assert.fail(s) } };
  const code = await run(['report', fixture('run.csv'), '--compare', join(dir, 'baseline.json'), '--json', join(dir, 'now.json')], io);
  assert.equal(code, 0);
  assert.match(out, /## Compared with `baseline\.json`/);
  const now = JSON.parse(readFileSync(join(dir, 'now.json'), 'utf8'));
  assert.equal(now.comparison.rows.find((r) => r.status === 'removed').timing, 'cache');
});

test('a file that is not a report is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k6st-'));
  writeFileSync(join(dir, 'x.json'), '{"rows":[]}');
  writeFileSync(join(dir, 'y.json'), 'not json');
  await assert.rejects(loadBaseline(join(dir, 'x.json')), /not a k6-server-timing JSON report/);
  await assert.rejects(loadBaseline(join(dir, 'y.json')), /not valid JSON/);
  let err = '';
  const code = await run(['report', fixture('run.csv'), '--compare', join(dir, 'x.json')], {
    stdout: { write() {} },
    stderr: { write: (s) => (err += s) },
  });
  assert.equal(code, 1);
  assert.match(err, /not a k6-server-timing JSON report/);
});

test('comparison warns when timingTag or --no-total differ', async () => {
  const base = await buildReport(fixture('run.ndjson'));
  const noTotal = await buildReport(fixture('run.ndjson'), { includeTotal: false });
  const cmp = compareReports(noTotal, base);
  assert.equal(cmp.warnings.length, 1);
  assert.match(cmp.warnings[0], /--no-total differs: http_req_duration is in the baseline and not in the current run, so its rows show as removed/);

  const otherTag = structuredClone(base);
  otherTag.options.timingTag = 'st';
  assert.match(compareReports(base, otherTag).warnings.join('\n'), /timingTag differs: baseline "st", current "timing"/);

  // a baseline written before includeTotal was recorded: inferred from its rows
  const old = structuredClone(base);
  delete old.options.includeTotal;
  assert.deepEqual(compareReports(base, old).warnings, []);
  assert.equal(compareReports(noTotal, old).warnings.length, 1);
});
