// Joins a capacity series (instance count, pool size) to samples as-of their time, so it only needs a row per change.

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseCsvLine, parseTimestamp } from './read.js';
import { Series, summarize } from './stats.js';
import { compareRows, fmt, mdTable } from './report.js';
import type { Sample } from './read.js';
import type { Summary } from './stats.js';

export interface CapacityPoint {
  time: number;
  value: string;
}

export interface Capacity {
  label: string;
  points: CapacityPoint[];
}

export interface CapacityRow extends Summary {
  timing: string;
  capacity: string;
}

export interface CapacityResult {
  label: string;
  points: number;
  unmatchedSamples: number;
  rows: CapacityRow[];
}

/** "3", "3.0" and "03" are one level, written "3"; anything else (a pool name) is kept as text. */
export function capacityLevel(value: string): string {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) ? String(n) : value;
}

/**
 * timestamp,value rows (a zone-less timestamp is UTC), in any order. An optional header, the first
 * non-blank non-# line, names the value. Points come back sorted by time.
 */
export async function loadCapacity(path: string): Promise<Capacity> {
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  const points: CapacityPoint[] = [];
  let label = 'capacity';
  let lineNo = 0;
  let firstRow = true;
  for await (const raw of rl) {
    lineNo++;
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const isFirst = firstRow;
    firstRow = false;
    const [ts, value] = parseCsvLine(line).map((f) => f.trim());
    const time = parseTimestamp(ts);
    if (Number.isNaN(time)) {
      if (isFirst) {
        if (value) label = value;
        continue;
      }
      throw new Error(`${path}:${lineNo}: cannot read timestamp "${ts}"`);
    }
    if (value === undefined || value === '') throw new Error(`${path}:${lineNo}: missing value`);
    points.push({ time, value: capacityLevel(value) });
  }
  if (points.length === 0) throw new Error(`${path}: no capacity rows`);
  points.sort((a, b) => a.time - b.time);
  return { label, points };
}

/** Value in effect at time t, or null before the first point. */
export function capacityAt(points: CapacityPoint[], t: number): string | null {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].time <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found === -1 ? null : points[found].value;
}

/** Collector to pass as buildReport's onKeptSample. */
export function capacityCollector(capacity: Capacity) {
  const groups = new Map<string, Series>();
  let unmatched = 0;
  const onKeptSample = (sample: Sample, timing: string) => {
    const level = capacityAt(capacity.points, sample.time);
    if (level === null) {
      unmatched++;
      return;
    }
    const key = timing + '\u0000' + level;
    let s = groups.get(key);
    if (!s) groups.set(key, (s = new Series()));
    s.push(sample.value);
  };
  const result = (): CapacityResult => {
    const rows: (CapacityRow & { route?: string; phase?: string })[] = [];
    for (const [key, series] of groups) {
      const [timing, level] = key.split('\u0000');
      rows.push({ timing, route: '', phase: '', capacity: level, ...summarize(series.sortedValues()) });
    }
    const num = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
    rows.sort((a, b) => {
      const byTiming = compareRows(a as CapacityRow & { route: string; phase: string }, b as CapacityRow & { route: string; phase: string });
      if (byTiming) return byTiming;
      const na = num(a.capacity);
      const nb = num(b.capacity);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return a.capacity < b.capacity ? -1 : a.capacity > b.capacity ? 1 : 0;
    });
    for (const r of rows) {
      delete r.route;
      delete r.phase;
    }
    return { label: capacity.label, points: capacity.points.length, unmatchedSamples: unmatched, rows };
  };
  return { onKeptSample, result };
}

export function renderCapacity(cap: CapacityResult): string {
  const out = [`## By ${cap.label}`, ''];
  out.push(`Each sample is matched to the last \`${cap.label}\` value recorded at or before it (${cap.points} points).`);
  if (cap.unmatchedSamples) out.push(`${cap.unmatchedSamples} sample(s) came before the first point and are not in this table.`);
  out.push('');
  out.push(
    mdTable(
      ['timing', cap.label, 'count', 'p50', 'p90', 'p95', 'p99', 'max'],
      cap.rows.map((r) => [r.timing, r.capacity, r.count, fmt(r.p50), fmt(r.p90), fmt(r.p95), fmt(r.p99), fmt(r.max)])
    ),
    ''
  );
  return out.join('\n');
}
