// Matches k6's Trend percentiles (linear interpolation, rank = p * (n - 1)), so the numbers agree with k6's summary.

export interface Summary {
  count: number;
  min: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

/** Growable Float64Array: 8 bytes per sample. */
export class Series {
  values: Float64Array;
  length: number;
  sorted: boolean;

  constructor() {
    this.values = new Float64Array(64);
    this.length = 0;
    this.sorted = true;
  }

  push(v: number): void {
    if (this.length === this.values.length) {
      const next = new Float64Array(this.values.length * 2);
      next.set(this.values);
      this.values = next;
    }
    if (this.length > 0 && v < this.values[this.length - 1]) this.sorted = false;
    this.values[this.length++] = v;
  }

  sortedValues(): Float64Array {
    const view = this.values.subarray(0, this.length);
    if (!this.sorted) {
      view.sort();
      this.sorted = true;
    }
    return view;
  }
}

/** Percentile of an ascending array, p in [0, 100]. Empty input gives NaN. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  if (!(p >= 0 && p <= 100)) throw new RangeError('percentile must be between 0 and 100, got ' + p);
  const i = (p / 100) * (n - 1);
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** count, min, mean, p50, p90, p95, p99, max of an ascending array. */
export function summarize(sorted: ArrayLike<number>): Summary {
  const n = sorted.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  return {
    count: n,
    min: n ? sorted[0] : NaN,
    mean: n ? sum / n : NaN,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: n ? sorted[n - 1] : NaN,
  };
}

/** Parses "30s", "1m30s", "500ms", "2h" or bare seconds into milliseconds. */
export function parseDurationMs(value: unknown): number {
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gy;
  const unit: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000 };
  let total = 0;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(s)) !== null) {
    total += Number(m[1]) * unit[m[2]];
    consumed = re.lastIndex;
  }
  if (!s || consumed !== s.length) throw new Error(`cannot read duration "${value}" (use e.g. 30s, 2m, 1m30s)`);
  return total;
}
