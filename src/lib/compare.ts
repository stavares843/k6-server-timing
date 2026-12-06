// Compares two reports written by `k6-server-timing report --json`.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { ALL, TOTAL_TIMING, compareRows, fmt, mdTable } from './report.js';
import type { Report, Row, RowKey } from './report.js';

export type Baseline = Report & { file: string };
type ReportLike = Pick<Report, 'rows'> & { options?: Partial<Report['options']>; missingHeader?: Partial<Report['missingHeader']> };

export interface ComparisonRow extends RowKey {
  status: 'both' | 'new' | 'removed';
  count: number | null;
  baseCount: number | null;
  [key: string]: string | number | null;
}

export interface Comparison {
  baseline: string;
  warnings: string[];
  missingHeaderRate: { base: number | null; current: number | null };
  rows: ComparisonRow[];
}

type Percentile = 'p50' | 'p90' | 'p95' | 'p99' | 'max';

const KEYS: Percentile[] = ['p50', 'p90', 'p95', 'p99', 'max'];
const SEP = '\u0000';
const id = (r: RowKey) => r.timing + SEP + r.route + SEP + r.phase;

export async function loadBaseline(path: string): Promise<Baseline> {
  let data;
  try {
    data = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if ((e as NodeErrorLike).code === 'ENOENT') throw e;
    throw new Error(`baseline ${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (!data || data.tool !== 'k6-server-timing' || !Array.isArray(data.rows)) {
    throw new Error(`baseline ${path} is not a k6-server-timing JSON report (write one with --json)`);
  }
  return { ...data, source: data.source || basename(path), file: basename(path) };
}

function delta(cur: number, base: number): { abs: number | null; pct: number | null } {
  if (!Number.isFinite(cur) || !Number.isFinite(base)) return { abs: null, pct: null };
  return { abs: cur - base, pct: base === 0 ? null : ((cur - base) / base) * 100 };
}

/** Matches rows by timing, route and phase: "new" only in the current run, "removed" only in the baseline. */
export function compareReports(current: ReportLike, baseline: ReportLike & { file?: string; source?: string }): Comparison {
  const base = new Map<string, Row>(baseline.rows.map((r) => [id(r), r]));
  const seen = new Set<string>();
  const rows: ComparisonRow[] = [];
  for (const r of current.rows) {
    const b = base.get(id(r));
    seen.add(id(r));
    const entry: ComparisonRow = { timing: r.timing, route: r.route, phase: r.phase, status: b ? 'both' : 'new', count: r.count, baseCount: b ? b.count : null };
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
    const entry: ComparisonRow = { timing: b.timing, route: b.route, phase: b.phase, status: 'removed', count: null, baseCount: b.count };
    for (const k of KEYS) {
      entry[k] = null;
      entry['base_' + k] = b[k];
      entry['delta_' + k] = null;
      entry['pct_' + k] = null;
    }
    rows.push(entry);
  }
  rows.sort(compareRows);

  const warnings: string[] = [];
  const co: Partial<Report['options']> = current.options || {};
  const bo: Partial<Report['options']> = baseline.options || {};
  for (const k of ['metric', 'timingTag', 'routeTag', 'phaseTag', 'warmupMs'] as const) {
    if (JSON.stringify(co[k]) !== JSON.stringify(bo[k])) warnings.push(`${k} differs: baseline ${JSON.stringify(bo[k])}, current ${JSON.stringify(co[k])}`);
  }
  // Reports written before includeTotal was recorded: infer it from the rows.
  const hasTotal = (report: ReportLike) =>
    typeof (report.options || {}).includeTotal === 'boolean' ? report.options!.includeTotal! : report.rows.some((r) => r.timing === TOTAL_TIMING);
  const ct = hasTotal(current);
  const bt = hasTotal(baseline);
  if (ct !== bt) {
    warnings.push(`--no-total differs: ${TOTAL_TIMING} is ${bt ? 'in' : 'not in'} the baseline and ${ct ? 'in' : 'not in'} the current run, so its rows show as ${ct ? 'new' : 'removed'}`);
  }
  if (JSON.stringify([...(co.excludePhases || [])].sort()) !== JSON.stringify([...(bo.excludePhases || [])].sort())) {
    warnings.push(`excluded phases differ: baseline ${JSON.stringify(bo.excludePhases)}, current ${JSON.stringify(co.excludePhases)}`);
  }

  const cm: Partial<Report['missingHeader']> = current.missingHeader || {};
  const bm: Partial<Report['missingHeader']> = baseline.missingHeader || {};
  return {
    baseline: (baseline.file || baseline.source)!,
    warnings,
    missingHeaderRate: { base: bm.rate === undefined ? null : bm.rate, current: cm.rate === undefined ? null : cm.rate },
    rows,
  };
}

function signed(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '-';
  return (v > 0 ? '+' : '') + v.toFixed(digits);
}

function deltaCell(row: ComparisonRow, k: Percentile): string {
  if (row.status !== 'both') return row.status;
  const pct = row['pct_' + k] as number | null;
  return `${signed(row['delta_' + k] as number | null)}${pct === null ? '' : ` (${signed(pct, 1)}%)`}`;
}

export function renderComparison(cmp: Comparison): string {
  const out = [`## Compared with \`${cmp.baseline}\``, ''];
  out.push('Current value, then the change from the baseline. Positive means slower.', '');
  for (const w of cmp.warnings) out.push(`> Note: ${w}.`);
  if (cmp.warnings.length) out.push('');
  const { base, current } = cmp.missingHeaderRate;
  if (base !== null || current !== null) {
    const pct = (v: number | null) => (v === null ? '-' : (v * 100).toFixed(2) + '%');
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
