// Type definitions for k6-server-timing/k6 (the k6 module).
// Self-contained: the k6 types this module touches are described structurally,
// so @types/k6 is not required (but works alongside).

export interface ServerTimingEntry {
  /** Metric name, as sent (case preserved). */
  name: string;
  /** dur in milliseconds; 0 when absent or unparseable. */
  duration: number;
  /** desc, unquoted and unescaped; '' when absent. */
  description: string;
  /** Whether a dur parameter was present. */
  hasDuration: boolean;
  /** Whether dur was present and parsed as a number (false for "dur=" or "dur=abc"). */
  validDuration: boolean;
  /** Every parameter, first occurrence wins, names lowercased. */
  params: Record<string, string>;
}

/** Tag set accepted by k6 metrics. */
export type Tags = Record<string, string | number | boolean>;

/** The parts of a k6 http response this module reads. */
export interface ResponseLike {
  status?: number;
  headers?: Record<string, string | string[]>;
  request?: { url?: string };
  error?: string;
}

/** The parts of a k6 metric this module uses (Trend, Rate). */
export interface MetricLike {
  name: string;
  add(value: number | boolean, tags?: Tags): void;
}

/**
 * Parses Server-Timing header value(s). Never throws; malformed entries are
 * skipped. An array is treated as one value per header line.
 */
export function parseServerTiming(headerValue: string | string[] | null | undefined): ServerTimingEntry[];

/** Case-insensitive Server-Timing lookup in a k6 headers object. */
export function getServerTimingHeader(headers: Record<string, string | string[]> | null | undefined): string | undefined;

export const METRIC_NAME: 'server_timing';
export const MISSING_METRIC_NAME: 'server_timing_missing';
export const INVALID_METRIC_NAME: 'server_timing_invalid';
export const TIMING_TAG: 'timing';
export const DEFAULT_PREFIX: 'server_timing_';

/** Trend `server_timing`, one sample per entry, tagged timing=<name>. */
export const serverTimingTrend: MetricLike;
/** Rate `server_timing_missing`: 1 when a response had no usable header. */
export const serverTimingMissing: MetricLike;
/** Counter `server_timing_invalid`: entries with an empty, non-numeric or negative dur, tagged timing=<name>. */
export const serverTimingInvalid: MetricLike;

/** Metric name used for a timing's own Trend: prefix + name with [^A-Za-z0-9_] replaced by _. */
export function metricNameFor(timingName: string, prefix?: string): string;

export interface MetricsOptions {
  /** Default "server_timing_". */
  prefix?: string;
}

/**
 * Creates one Trend per timing name. Must be called in init context (script
 * top level). Throws a descriptive error otherwise.
 */
export function createServerTimingMetrics(names: string[], options?: MetricsOptions): Record<string, MetricLike>;

export interface TrackOptions {
  /** Added to every sample. Pass `name`: without it samples have no route tag (the URL is never used). */
  tags?: Tags;
  /**
   * Not needed: per-name Trends are found by timing name whatever prefix they
   * were created with. Accepted and ignored.
   * @deprecated
   */
  prefix?: string;
  /**
   * A name repeated in one response ("db;dur=1, db;dur=2"): 'sum' (default)
   * and 'max' record one sample per name and response, 'each' one per entry.
   */
  repeated?: RepeatedMode;
}

export type RepeatedMode = 'sum' | 'max' | 'each';

export const REPEATED_MODES: RepeatedMode[];

/** Records a response's Server-Timing entries. Returns the parsed entries. */
export function trackServerTiming(res: ResponseLike, options?: TrackOptions): ServerTimingEntry[];

export interface RequireOptions {
  /** Timing names that must be present. */
  names?: string[];
  /** HTTP method, default GET. */
  method?: string;
  /** Request body. */
  body?: string | object | ArrayBuffer | null;
}

/**
 * Makes one request (meant for setup()) and calls exec.test.abort() when the
 * header is missing or lacks any expected name. Returns the parsed entries.
 *
 * @param params k6 request params (headers, tags, timeout, ...)
 */
export function requireServerTiming(url: string, params?: object | null, options?: RequireOptions): ServerTimingEntry[];

export type Phase = 'warmup' | 'ramp-up' | 'sustain' | 'ramp-down' | 'setup' | 'after' | (string & {});

export const PHASES: {
  readonly WARMUP: 'warmup';
  readonly RAMP_UP: 'ramp-up';
  readonly SUSTAIN: 'sustain';
  readonly RAMP_DOWN: 'ramp-down';
};

export interface Stage {
  duration: string | number;
  target: number;
}

export interface StageOptions {
  /** Leading stage count, or a duration such as "30s". */
  warmup?: number | string;
  /** startVUs / startRate of the scenario. Default 0. */
  startTarget?: number;
}

export interface ClassifiedStage {
  index: number;
  startMs: number;
  endMs: number;
  target: number;
  phase: Phase;
}

export interface PhaseRange {
  name: string;
  /** End of the range from scenario start; omit for an open-ended last range. */
  until?: string | number;
}

export interface PhaseConfig {
  /** Explicit time ranges; win over stages when set. */
  ranges?: PhaseRange[];
  /** Leading stage count, or a duration such as "30s". */
  warmup?: number | string;
  /** VU tag name, default "phase" (tagPhase only). */
  tag?: string;
}

/** k6 duration ("1m30s", "500ms") or milliseconds, to milliseconds. */
export function parseDuration(value: string | number): number;
export function classifyStages(stages: Stage[], options?: StageOptions): ClassifiedStage[];
export function phaseFromStages(stages: Stage[], elapsedMs: number, options?: StageOptions): Phase;
export function phaseFromRanges(ranges: PhaseRange[], elapsedMs: number): Phase;
/** Phase of the calling VU, from k6/execution. "setup" outside a scenario. */
export function currentPhase(config?: PhaseConfig): Phase;
/** currentPhase(), stored as a VU tag so later samples carry it. */
export function tagPhase(config?: PhaseConfig): Phase;

export const SUMMARY_TREND_STATS: string[];

export interface SummaryConfig {
  names?: string[];
  /** Values of the `name` tag to split by. Cannot contain "," or "}". */
  routes?: string[];
  /** Values of the `group` tag, e.g. "::checkout". */
  groups?: string[];
}

/** Threshold keys with empty criteria, which make k6 keep those submetrics. */
export function serverTimingThresholds(cfg: SummaryConfig): Record<string, never[]>;

/** Copy of options with the submetric thresholds and summaryTrendStats merged in. */
export function withServerTimingSummary<T extends object>(
  options: T,
  cfg: SummaryConfig
): T & { thresholds: Record<string, unknown[]>; summaryTrendStats: string[] };

export function parseMetricKey(key: string): { base: string; tags: Record<string, string> };

export interface SummaryRow {
  timing: string;
  group: string;
  name: string;
  count: number | undefined;
  p50: number | undefined;
  p90: number | undefined;
  p95: number | undefined;
  p99: number | undefined;
  max: number | undefined;
}

/** handleSummary data, loosely typed. */
export interface SummaryData {
  metrics: Record<string, { type: string; values: Record<string, number> }>;
  [key: string]: unknown;
}

export function serverTimingSummaryRows(data: SummaryData, options?: MetricsOptions): SummaryRow[];

/** Plain-text table for handleSummary. */
export function serverTimingTextSummary(data: SummaryData, options?: MetricsOptions): string;
