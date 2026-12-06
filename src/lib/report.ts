// Builds the per timing x route x phase report from a k6 output file.

import { basename } from 'node:path';
import { readSamples } from './read.js';
import type { Format, Sample } from './read.js';
import { Series, summarize } from './stats.js';
import type { Summary } from './stats.js';
import type { CapacityResult } from './capacity.js';
import type { Comparison } from './compare.js';

export interface ReportOptions {
  metric?: string;
  missingMetric?: string;
  timingTag?: string;
  routeTag?: string;
  phaseTag?: string;
  excludePhases?: string[];
  warmupMs?: number;
  includeTotal?: boolean;
  maxRoutes?: number;
  format?: Format;
  onKeptSample?: (sample: Sample, timing: string, route: string, phase: string) => void;
}

export interface Row extends Summary {
  timing: string;
  route: string;
  phase: string;
}

/** What compareRows orders by. */
export interface RowKey {
  timing: string;
  route: string;
  phase: string;
}

export interface MissingByRoute {
  route: string;
  requests: number;
  missing: number;
  rate: number;
}

export interface Report {
  tool: 'k6-server-timing';
  reportVersion: number;
  source: string;
  format: Format | null;
  options: {
    metric: string;
    timingTag: string;
    routeTag: string;
    phaseTag: string;
    excludePhases: string[];
    warmupMs: number;
    includeTotal: boolean;
    maxRoutes: number;
  };
  samples: {
    read: number;
    used: number;
    excludedSetup: number;
    excludedByPhase: number;
    excludedByWarmup: number;
    foldedRoutes: number;
    malformedLines: number;
    truncatedInput: boolean;
  };
  warnings: string[];
  missingHeader: {
    requests: number;
    missing: number;
    rate: number | null;
    byRoute: MissingByRoute[];
  };
  rows: Row[];
  capacity?: CapacityResult;
  comparison?: Comparison;
}

export const ALL = '(all)';
export const NONE = '(none)';
export const OTHER = '(other)';
export const TOTAL_TIMING = 'http_req_duration';

export const DEFAULTS = {
  metric: 'server_timing',
  missingMetric: 'server_timing_missing',
  timingTag: 'timing',
  routeTag: 'name',
  phaseTag: 'phase',
  excludePhases: ['warmup'],
  warmupMs: 0,
  includeTotal: true,
  maxRoutes: 1000,
};

const SEP = '\u0000';

/** Collects samples into groups. The capacity join adds its own grouping through options.onKeptSample. */
export async function buildReport(path: string, options: ReportOptions = {}): Promise<Report> {
  const o: Required<Omit<ReportOptions, 'format' | 'onKeptSample'>> & ReportOptions = { ...DEFAULTS, ...options };
  const excluded = new Set(o.excludePhases || []);
  const metrics = [o.metric, o.missingMetric];
  if (o.includeTotal) metrics.push(TOTAL_TIMING);

  const groups = new Map<string, Series>(); // timing SEP route SEP phase -> Series
  const missing = new Map<string, { requests: number; missing: number }>(); // route -> counts
  const counts = { read: 0, used: 0, excludedSetup: 0, excludedByPhase: 0, excludedByWarmup: 0 };
  let firstTime: number | null = null;
  // Capped, since a route tag holding raw URLs with ids would grow without bound; later routes fold into OTHER.
  const routes = new Set<string>();
  let foldedSamples = 0;
  const routeOf = (raw: string) => {
    if (raw === NONE || routes.has(raw)) return raw;
    if (routes.size < o.maxRoutes) {
      routes.add(raw);
      return raw;
    }
    foldedSamples++;
    return OTHER;
  };

  const add = (key: string, v: number) => {
    let s = groups.get(key);
    if (!s) groups.set(key, (s = new Series()));
    s.push(v);
  };

  const stats = await readSamples(path, { metrics, format: o.format }, (s) => {
    counts.read++;
    // setup() and teardown() requests (requireServerTiming, logins) are not load
    if (s.tags.group === '::setup' || s.tags.group === '::teardown') {
      counts.excludedSetup++;
      return;
    }
    if (firstTime === null) firstTime = s.time;
    const phase = s.tags[o.phaseTag] !== undefined ? s.tags[o.phaseTag] : NONE;
    if (excluded.has(phase)) {
      counts.excludedByPhase++;
      return;
    }
    if (o.warmupMs > 0 && s.time - firstTime! < o.warmupMs) {
      counts.excludedByWarmup++;
      return;
    }
    const route = routeOf(s.tags[o.routeTag] !== undefined ? s.tags[o.routeTag] : NONE);
    if (s.metric === o.missingMetric) {
      let m = missing.get(route);
      if (!m) missing.set(route, (m = { requests: 0, missing: 0 }));
      m.requests++;
      if (s.value > 0) m.missing++;
      return;
    }
    let timing: string;
    if (s.metric === o.metric) {
      timing = s.tags[o.timingTag];
      if (timing === undefined) return;
    } else {
      timing = TOTAL_TIMING;
    }
    counts.used++;
    add(timing + SEP + route + SEP + phase, s.value);
    add(timing + SEP + route + SEP + ALL, s.value);
    if (o.onKeptSample) o.onKeptSample(s, timing, route, phase);
  });

  const rows: Row[] = [];
  for (const [key, series] of groups) {
    const [timing, route, phase] = key.split(SEP);
    rows.push({ timing, route, phase, ...summarize(series.sortedValues()) });
  }
  rows.sort(compareRows);

  let reqTotal = 0;
  let missTotal = 0;
  const missingByRoute: MissingByRoute[] = [];
  for (const [route, m] of [...missing].sort((a, b) => cmp(a[0], b[0]))) {
    reqTotal += m.requests;
    missTotal += m.missing;
    missingByRoute.push({ route, requests: m.requests, missing: m.missing, rate: m.missing / m.requests });
  }

  const warnings: string[] = [];
  if (stats.truncated) {
    warnings.push(`truncated input: the gzip data ends early or is corrupt (${stats.truncated}); the report covers the ${stats.lines} line(s) read before that`);
  }
  if (foldedSamples) {
    warnings.push(
      `more than ${o.maxRoutes} distinct values of the "${o.routeTag}" tag: ${foldedSamples} sample(s) of later routes are reported as ${OTHER}. ` +
        `Pass a route template as tags.name (not the URL), or raise --max-routes`
    );
  }

  return {
    tool: 'k6-server-timing',
    reportVersion: 1,
    source: basename(path),
    format: stats.format,
    options: {
      metric: o.metric,
      timingTag: o.timingTag,
      routeTag: o.routeTag,
      phaseTag: o.phaseTag,
      excludePhases: [...excluded],
      warmupMs: o.warmupMs,
      includeTotal: Boolean(o.includeTotal),
      maxRoutes: o.maxRoutes,
    },
    samples: { ...counts, foldedRoutes: foldedSamples, malformedLines: stats.malformed, truncatedInput: Boolean(stats.truncated) },
    warnings,
    missingHeader: {
      requests: reqTotal,
      missing: missTotal,
      rate: reqTotal ? missTotal / reqTotal : null,
      byRoute: missingByRoute,
    },
    rows,
  };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const PHASE_ORDER = ['warmup', 'ramp-up', 'sustain', 'ramp-down'];

function phaseRank(p: string): number {
  if (p === ALL) return -1;
  const i = PHASE_ORDER.indexOf(p);
  return i === -1 ? PHASE_ORDER.length : i;
}

export function compareRows(a: RowKey, b: RowKey): number {
  // http_req_duration last within a route, so the server breakdown reads first
  return (
    cmp(a.route, b.route) ||
    Number(a.timing === TOTAL_TIMING) - Number(b.timing === TOTAL_TIMING) ||
    cmp(a.timing, b.timing) ||
    phaseRank(a.phase) - phaseRank(b.phase) ||
    cmp(a.phase, b.phase)
  );
}

export function fmt(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '-';
}

export function mdCell(v: unknown): string {
  return String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function mdTable(header: string[], rows: unknown[][]): string {
  const lines = ['| ' + header.join(' | ') + ' |', '|' + header.map((h, i) => (i < header.findIndex((x) => x === 'count') ? ' --- ' : ' ---: ')).join('|') + '|'];
  for (const r of rows) lines.push('| ' + r.map(mdCell).join(' | ') + ' |');
  return lines.join('\n');
}

const STATS = ['count', 'p50', 'p90', 'p95', 'p99', 'max'];

/** Renders the report as Markdown. */
export function renderMarkdown(report: Report): string {
  const out = ['# Server-Timing report', ''];
  const o = report.options;
  const excl: string[] = [];
  if (o.excludePhases.length) excl.push(`phase ${o.excludePhases.join(', ')} (${report.samples.excludedByPhase} samples)`);
  if (o.warmupMs > 0) excl.push(`first ${o.warmupMs / 1000}s (${report.samples.excludedByWarmup} samples)`);
  out.push(`Source: \`${report.source}\` (${report.format}), ${report.samples.used} samples used.`);
  out.push(`Excluded: ${excl.length ? excl.join('; ') : 'nothing'}. Times in ms.`);
  const mh = report.missingHeader;
  if (mh.requests) {
    out.push(`Responses without Server-Timing: ${(mh.rate! * 100).toFixed(2)}% (${mh.missing} of ${mh.requests}).`);
  }
  if (report.samples.malformedLines) out.push(`Skipped ${report.samples.malformedLines} malformed line(s).`);
  for (const w of report.warnings || []) out.push(`> Warning: ${w}.`);
  out.push('');

  const all = report.rows.filter((r) => r.phase === ALL);
  out.push(`## By route and timing`, '');
  if (all.length === 0) {
    out.push(`No \`${o.metric}\` samples. Did the script call trackServerTiming(res)?`, '');
  } else {
    out.push(mdTable(['route', 'timing', ...STATS], all.map((r) => [r.route, r.timing, r.count, ...STATS.slice(1).map((k) => fmt(r[k as keyof Row]))])), '');
  }

  const phased = report.rows.filter((r) => r.phase !== ALL);
  const phases = new Set(phased.map((r) => r.phase));
  if (phases.size > 1 || (phases.size === 1 && !phases.has('(none)'))) {
    out.push('## By phase', '');
    out.push(
      mdTable(
        ['route', 'timing', 'phase', ...STATS],
        phased.map((r) => [r.route, r.timing, r.phase, r.count, ...STATS.slice(1).map((k) => fmt(r[k as keyof Row]))])
      ),
      ''
    );
  }

  const misses = mh.byRoute.filter((r) => r.missing > 0);
  if (misses.length) {
    out.push('## Responses without Server-Timing', '');
    out.push(mdTable(['route', 'count', 'missing', 'rate'], misses.map((r) => [r.route, r.requests, r.missing, (r.rate * 100).toFixed(2) + '%'])), '');
  }
  return out.join('\n');
}
