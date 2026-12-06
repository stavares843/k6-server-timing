// Compares two reports written by `k6-server-timing report --json`.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { ALL, TOTAL_TIMING, compareRows, fmt, mdTable } from './report.js';

const KEYS = ['p50', 'p90', 'p95', 'p99', 'max'];
const SEP = '\u0000';
const id = (r) => r.timing + SEP + r.route + SEP + r.phase;

export async function loadBaseline(path) {
  let data;
  try {
    data = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') throw e;
    throw new Error(`baseline ${path} is not valid JSON: ${e.message}`);
  }
  if (!data || data.tool !== 'k6-server-timing' || !Array.isArray(data.rows)) {
    throw new Error(`baseline ${path} is not a k6-server-timing JSON report (write one with --json)`);
  }
  return { ...data, source: data.source || basename(path), file: basename(path) };
}

function delta(cur, base) {
  if (!Number.isFinite(cur) || !Number.isFinite(base)) return { abs: null, pct: null };
  return { abs: cur - base, pct: base === 0 ? null : ((cur - base) / base) * 100 };
}

/**
 * Matches rows by timing, route and phase. Rows only in the current run are
 * "new", rows only in the baseline are "removed".
 */
export function compareReports(current, baseline) {
  const base = new Map(baseline.rows.map((r) => [id(r), r]));
  const seen = new Set();
  const rows = [];
  for (const r of current.rows) {
    const b = base.get(id(r));
    seen.add(id(r));
    const entry = { timing: r.timing, route: r.route, phase: r.phase, status: b ? 'both' : 'new', count: r.count, baseCount: b ? b.count : null };
    for (const k of KEYS) {
      entry[k] = r[k];
      entry['base_' + k] = b ? b[k] : null;
      const d = delta(r[k], b ? b[k] : NaN);
      entry['delta_' + k] = d.abs;
      entry['pct_' + k] = d.pct;
    }
    rows.push(entry);
  }
  for (const b of baseline.rows) {
    if (seen.has(id(b))) continue;
    const entry = { timing: b.timing, route: b.route, phase: b.phase, status: 'removed', count: null, baseCount: b.count };
    for (const k of KEYS) {
      entry[k] = null;
      entry['base_' + k] = b[k];
      entry['delta_' + k] = null;
      entry['pct_' + k] = null;
    }
    rows.push(entry);
  }
  rows.sort(compareRows);

  const warnings = [];
  const co = current.options || {};
  const bo = baseline.options || {};
  for (const k of ['metric', 'timingTag', 'routeTag', 'phaseTag', 'warmupMs']) {
    if (JSON.stringify(co[k]) !== JSON.stringify(bo[k])) warnings.push(`${k} differs: baseline ${JSON.stringify(bo[k])}, current ${JSON.stringify(co[k])}`);
  }
  // Reports written before includeTotal was recorded: infer it from the rows.
  const hasTotal = (report) =>
    typeof (report.options || {}).includeTotal === 'boolean' ? report.options.includeTotal : report.rows.some((r) => r.timing === TOTAL_TIMING);
  const ct = hasTotal(current);
  const bt = hasTotal(baseline);
  if (ct !== bt) {
    warnings.push(`--no-total differs: ${TOTAL_TIMING} is ${bt ? 'in' : 'not in'} the baseline and ${ct ? 'in' : 'not in'} the current run, so its rows show as ${ct ? 'new' : 'removed'}`);
  }
  if (JSON.stringify([...(co.excludePhases || [])].sort()) !== JSON.stringify([...(bo.excludePhases || [])].sort())) {
    warnings.push(`excluded phases differ: baseline ${JSON.stringify(bo.excludePhases)}, current ${JSON.stringify(co.excludePhases)}`);
  }

  const cm = current.missingHeader || {};
  const bm = baseline.missingHeader || {};
  return {
    baseline: baseline.file || baseline.source,
    warnings,
    missingHeaderRate: { base: bm.rate === undefined ? null : bm.rate, current: cm.rate === undefined ? null : cm.rate },
    rows,
  };
}

function signed(v, digits = 2) {
  if (v === null || !Number.isFinite(v)) return '-';
  return (v > 0 ? '+' : '') + v.toFixed(digits);
}

function deltaCell(row, k) {
  if (row.status !== 'both') return row.status;
  const pct = row['pct_' + k];
  return `${signed(row['delta_' + k])}${pct === null ? '' : ` (${signed(pct, 1)}%)`}`;
}

export function renderComparison(cmp) {
  const out = [`## Compared with \`${cmp.baseline}\``, ''];
  out.push('Current value, then the change from the baseline. Positive means slower.', '');
  for (const w of cmp.warnings) out.push(`> Note: ${w}.`);
  if (cmp.warnings.length) out.push('');
  const { base, current } = cmp.missingHeaderRate;
  if (base !== null || current !== null) {
    const pct = (v) => (v === null ? '-' : (v * 100).toFixed(2) + '%');
    out.push(`Responses without Server-Timing: ${pct(base)} before, ${pct(current)} now.`, '');
  }
  const rows = cmp.rows.filter((r) => r.phase === ALL);
  out.push(
    mdTable(
      ['route', 'timing', 'count', 'p50', 'p50 change', 'p95', 'p95 change', 'p99', 'p99 change'],
      rows.map((r) => [
        r.route,
        r.timing,
        r.count === null ? '-' : r.count,
        fmt(r.p50),
        deltaCell(r, 'p50'),
        fmt(r.p95),
        deltaCell(r, 'p95'),
        fmt(r.p99),
        deltaCell(r, 'p99'),
      ])
    ),
    ''
  );
  return out.join('\n');
}
