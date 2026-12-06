// k6-server-timing: read the W3C Server-Timing header in k6 load tests.
// Single self-contained ES module for the k6 runtime. No Node APIs, no npm
// dependencies; only k6 built-in modules.
//
// Written against the W3C Server Timing specification:
//   Server-Timing = #server-timing-metric
//   server-timing-metric = metric-name *( OWS ";" OWS server-timing-param )
//   server-timing-param = param-name OWS "=" OWS ( token / quoted-string )
// The syntax is kept conservative (no optional chaining, no ??) so it runs on
// every k6 release with ES module support.

import http from 'k6/http';
import exec from 'k6/execution';
import { Trend, Rate, Counter } from 'k6/metrics';

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

var TOKEN_CHARS = "!#$%&'*+-.^_`|~";

function isTokenChar(ch) {
  if (!ch) return false;
  var c = ch.charCodeAt(0);
  if (c >= 48 && c <= 57) return true; // 0-9
  if (c >= 65 && c <= 90) return true; // A-Z
  if (c >= 97 && c <= 122) return true; // a-z
  return TOKEN_CHARS.indexOf(ch) !== -1;
}

function isOWS(ch) {
  return ch === ' ' || ch === '\t';
}

function Cursor(text) {
  this.s = text;
  this.i = 0;
}

Cursor.prototype.peek = function () {
  return this.s.charAt(this.i);
};

Cursor.prototype.done = function () {
  return this.i >= this.s.length;
};

Cursor.prototype.skipOWS = function () {
  while (!this.done() && isOWS(this.peek())) this.i++;
};

Cursor.prototype.token = function () {
  var start = this.i;
  while (!this.done() && isTokenChar(this.peek())) this.i++;
  return this.s.slice(start, this.i);
};

// Reads a quoted-string starting at the opening quote. A backslash escapes the
// next character. Returns null when the closing quote is missing.
Cursor.prototype.quoted = function () {
  var out = '';
  this.i++; // opening quote
  while (!this.done()) {
    var ch = this.peek();
    this.i++;
    if (ch === '\\') {
      if (this.done()) return null;
      out += this.peek();
      this.i++;
    } else if (ch === '"') {
      return out;
    } else {
      out += ch;
    }
  }
  return null;
};

// Moves to just past the next comma that is not inside a quoted string, so a
// malformed entry is dropped without losing the entries after it.
Cursor.prototype.skipToNextMetric = function () {
  while (!this.done()) {
    var ch = this.peek();
    if (ch === '"') {
      if (this.quoted() === null) {
        this.i = this.s.length;
        return;
      }
      continue;
    }
    this.i++;
    if (ch === ',') return;
  }
};

function parseDur(value) {
  // The spec converts dur with the HTML rules for floating-point numbers and
  // uses 0 when that fails. parseFloat follows the same leading-prefix rule.
  // NaN means it failed, so the caller can tell a real 0 from a bad value.
  var n = parseFloat(value);
  return isFinite(n) ? n : NaN;
}

function parseOneMetric(cur) {
  var name = cur.token();
  if (!name) return null;
  var metric = { name: name, duration: 0, description: '', hasDuration: false, validDuration: false, params: {} };
  var sawDesc = false;
  for (;;) {
    cur.skipOWS();
    if (cur.done() || cur.peek() === ',') return metric;
    if (cur.peek() !== ';') return null; // junk after the name or a param
    cur.i++;
    cur.skipOWS();
    var pname = cur.token().toLowerCase();
    if (!pname) return null;
    cur.skipOWS();
    var value = '';
    if (cur.peek() === '=') {
      cur.i++;
      cur.skipOWS();
      if (cur.peek() === '"') {
        value = cur.quoted();
        if (value === null) return null;
      } else {
        value = cur.token();
      }
    }
    // Only the first occurrence of each parameter counts.
    if (Object.prototype.hasOwnProperty.call(metric.params, pname)) continue;
    metric.params[pname] = value;
    if (pname === 'dur') {
      var d = parseDur(value);
      metric.hasDuration = true;
      metric.validDuration = !isNaN(d);
      metric.duration = metric.validDuration ? d : 0;
    } else if (pname === 'desc' && !sawDesc) {
      metric.description = value;
      sawDesc = true;
    }
  }
}

/**
 * Parses one or more Server-Timing header values.
 *
 * Accepts a string, an array of strings (one per header line) or a missing
 * value. k6 joins repeated response headers with ", ", which is also the list
 * separator of the header, so the joined value parses the same as the lines.
 *
 * Each entry: { name, duration, description, hasDuration, validDuration, params }.
 * duration is 0 and hasDuration false when no dur param was sent, matching
 * the browser PerformanceServerTiming defaults. A dur that is empty or not a
 * number is also 0, as the spec says, but with validDuration false, so a
 * caller can tell it from a real 0. Parameter names are compared
 * case-insensitively and stored lowercased. Malformed entries are skipped;
 * the function never throws.
 */
export function parseServerTiming(headerValue) {
  if (headerValue === undefined || headerValue === null) return [];
  if (Array.isArray(headerValue)) {
    var all = [];
    for (var h = 0; h < headerValue.length; h++) {
      all = all.concat(parseServerTiming(headerValue[h]));
    }
    return all;
  }
  var cur = new Cursor(String(headerValue));
  var out = [];
  while (!cur.done()) {
    cur.skipOWS();
    if (cur.peek() === ',') {
      cur.i++;
      continue;
    }
    if (cur.done()) break;
    var metric = parseOneMetric(cur);
    if (metric) {
      out.push(metric);
      if (cur.peek() === ',') cur.i++;
    } else {
      cur.skipToNextMetric();
    }
  }
  return out;
}

/**
 * Returns the Server-Timing value from a k6 response headers object, looked up
 * case-insensitively. Returns undefined when the header is absent.
 */
export function getServerTimingHeader(headers) {
  if (!headers) return undefined;
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === 'server-timing') {
      var v = headers[keys[i]];
      if (Array.isArray(v)) return v.join(', ');
      return v;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------
//
// k6 only lets scripts create metrics in the init context (module top level);
// `new Trend()` inside the default function throws "metrics must be declared
// in the init context". A timing name first seen in a response is therefore
// too late to get a metric of its own. Three metrics are created here, at import
// time, which is init context:
//
//   server_timing          Trend, one sample per timing entry, tagged
//                          timing=<name>. Covers every name, including ones
//                          nobody listed up front.
//   server_timing_missing  Rate, 1 for a response with no usable header,
//                          0 otherwise.
//   server_timing_invalid  Counter of entries whose dur was empty, not a
//                          number or negative. They are not recorded.
//
// createServerTimingMetrics(['app', 'db']) can add one Trend per known name
// (server_timing_app, server_timing_db), which shows up in the default k6
// summary without thresholds. It must also run in init context.

export var METRIC_NAME = 'server_timing';
export var MISSING_METRIC_NAME = 'server_timing_missing';
export var INVALID_METRIC_NAME = 'server_timing_invalid';
export var TIMING_TAG = 'timing';
export var DEFAULT_PREFIX = 'server_timing_';

export var serverTimingTrend = new Trend(METRIC_NAME, true);
export var serverTimingMissing = new Rate(MISSING_METRIC_NAME);
export var serverTimingInvalid = new Counter(INVALID_METRIC_NAME);

var registered = {}; // metric name -> Trend
// Per-name Trends are looked up by timing name, not by rebuilding the metric
// name from a prefix: a script that created them with { prefix: 'st_' } and
// then calls trackServerTiming(res) without that prefix still feeds them.
var trendsByTiming = {}; // timing name as listed -> [Trend]
var timingByMetric = {}; // metric name -> timing name as listed

/**
 * Turns a timing name into a valid k6 metric name fragment
 * ([A-Za-z0-9_] only).
 */
export function metricNameFor(timingName, prefix) {
  var p = prefix === undefined ? DEFAULT_PREFIX : prefix;
  return p + String(timingName).replace(/[^A-Za-z0-9_]/g, '_');
}

/**
 * Creates one Trend per timing name. Call it at the top level of the script
 * (init context). Returns { [timingName]: Trend }.
 */
export function createServerTimingMetrics(names, options) {
  var prefix = options && options.prefix !== undefined ? options.prefix : DEFAULT_PREFIX;
  if (!Array.isArray(names)) throw new Error('createServerTimingMetrics expects an array of timing names');
  var out = {};
  for (var i = 0; i < names.length; i++) {
    var full = metricNameFor(names[i], prefix);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(full)) {
      throw new Error('k6-server-timing: "' + full + '" is not a valid k6 metric name');
    }
    if (full === METRIC_NAME || full === MISSING_METRIC_NAME || full === INVALID_METRIC_NAME) {
      throw new Error('k6-server-timing: timing "' + names[i] + '" would reuse the built-in metric ' + full + '; pass a different prefix');
    }
    var trend;
    try {
      trend = registered[full] || new Trend(full, true);
    } catch (e) {
      throw new Error(
        'k6-server-timing: createServerTimingMetrics must be called at the top level of the script ' +
          '(k6 init context), not inside default(), setup() or teardown(). Unlisted names are still ' +
          'recorded in the ' + METRIC_NAME + ' metric with a ' + TIMING_TAG + ' tag. (' + e + ')'
      );
    }
    registered[full] = trend;
    var list = trendsByTiming[names[i]] || (trendsByTiming[names[i]] = []);
    if (list.indexOf(trend) === -1) list.push(trend);
    if (timingByMetric[full] === undefined) timingByMetric[full] = names[i];
    out[names[i]] = trend;
  }
  return out;
}

var warnedNoName = false;

function warnNoName() {
  if (warnedNoName) return;
  warnedNoName = true;
  console.warn(
    'k6-server-timing: trackServerTiming was called without tags.name, so its samples have no route. ' +
      'Pass the same params you gave the request, e.g. trackServerTiming(res, { tags: { name: "GET /users/:id" } }).'
  );
}

function copyTags(tags) {
  var out = {};
  if (tags) {
    var keys = Object.keys(tags);
    for (var i = 0; i < keys.length; i++) out[keys[i]] = String(tags[keys[i]]);
  }
  return out;
}

/**
 * Records the Server-Timing entries of a k6 response.
 *
 *   res      k6 http response
 *   options  { tags, prefix, repeated }
 *            tags    added to every sample. Pass the same `name` tag you gave
 *                    the request so timings and http_req_duration line up.
 *                    Without it the samples carry no name tag at all (and a
 *                    warning is logged once): the request URL is not used,
 *                    because URLs with ids make one tag value per id, which
 *                    grows every output and the CLI without bound.
 *            prefix  not needed: per-name Trends are found by timing name,
 *                    whatever prefix createServerTimingMetrics was given.
 *                    Accepted for compatibility and ignored.
 *            repeated  what to do when a response repeats a name, as in
 *                    "db;dur=1, db;dur=2, db;dur=3":
 *                    'sum'  (default) one sample per name and response, the
 *                           total: 6. Counts stay per request.
 *                    'max'  one sample per name and response, the largest: 3.
 *                    'each' one sample per entry: 1, 2 and 3.
 *
 * One sample per timing name (see repeated) goes to
 * server_timing{timing:<name>}, and also to the per-name Trend when one was
 * created. Entries without dur (for example cache;desc=hit) are returned but
 * not recorded. Entries whose dur is empty, not a number or negative are not
 * recorded either; each adds 1 to server_timing_invalid{timing:<name>}.
 * Returns the parsed entries, one per entry as sent.
 */
export var REPEATED_MODES = ['sum', 'max', 'each'];

// Collapses entries that share a name, per REPEATED_MODES. Keeps the order in
// which names first appear. Returns [{ name, value }].
function combineRepeated(entries, mode) {
  var out = [];
  var at = {};
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (mode === 'each' || !Object.prototype.hasOwnProperty.call(at, e.name)) {
      at[e.name] = out.length;
      out.push({ name: e.name, value: e.duration });
    } else if (mode === 'sum') {
      out[at[e.name]].value += e.duration;
    } else if (e.duration > out[at[e.name]].value) {
      out[at[e.name]].value = e.duration;
    }
  }
  return out;
}

export function trackServerTiming(res, options) {
  var opts = options || {};
  var repeated = opts.repeated === undefined ? 'sum' : opts.repeated;
  if (REPEATED_MODES.indexOf(repeated) === -1) {
    throw new Error('k6-server-timing: repeated must be one of ' + REPEATED_MODES.join(', ') + ', got "' + repeated + '"');
  }
  var tags = copyTags(opts.tags);
  if (tags.name === undefined) warnNoName();

  var entries = parseServerTiming(getServerTimingHeader(res && res.headers));
  if (entries.length === 0) {
    serverTimingMissing.add(1, tags);
    return entries;
  }
  serverTimingMissing.add(0, tags);

  var timed = [];
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (!e.hasDuration) continue;
    if (!e.validDuration || !isFinite(e.duration) || e.duration < 0) {
      var badTags = copyTags(tags);
      badTags[TIMING_TAG] = e.name;
      serverTimingInvalid.add(1, badTags);
      continue;
    }
    timed.push(e);
  }
  var samples = combineRepeated(timed, repeated);
  for (var j = 0; j < samples.length; j++) {
    var sampleTags = copyTags(tags);
    sampleTags[TIMING_TAG] = samples[j].name;
    serverTimingTrend.add(samples[j].value, sampleTags);
    var own = trendsByTiming[samples[j].name];
    if (own) for (var k = 0; k < own.length; k++) own[k].add(samples[j].value, tags);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Pre-flight check for setup()
// ---------------------------------------------------------------------------

/**
 * Makes one request and aborts the whole test (k6/execution test.abort) when
 * the response has no Server-Timing header, or lacks any of the expected
 * timing names. Use it in setup() so a long run does not finish with empty
 * DB and API columns.
 *
 *   url      request URL
 *   params   k6 request params (headers, tags, timeout, ...)
 *   options  { names: ['app', 'db'], method: 'GET', body: null }
 *
 * Returns the parsed entries when the check passes.
 */
export function requireServerTiming(url, params, options) {
  var opts = options || {};
  var method = (opts.method || 'GET').toUpperCase();
  var names = opts.names || [];
  var res = http.request(method, url, opts.body === undefined ? null : opts.body, params || {});
  var where = method + ' ' + url + ' (HTTP ' + res.status + ')';

  if (!res.status) {
    exec.test.abort('k6-server-timing: ' + where + ' failed before a response arrived: ' + (res.error || 'no response'));
  }
  var header = getServerTimingHeader(res.headers);
  if (header === undefined) {
    exec.test.abort(
      'k6-server-timing: ' + where + ' returned no Server-Timing header. Make the server emit it ' +
        '(and expose it through any proxy or CDN in front) before running the load test.'
    );
  }
  var entries = parseServerTiming(header);
  var seen = {};
  for (var i = 0; i < entries.length; i++) seen[entries[i].name] = true;
  var missing = [];
  for (var j = 0; j < names.length; j++) if (!seen[names[j]]) missing.push(names[j]);
  if (entries.length === 0 || missing.length > 0) {
    exec.test.abort(
      'k6-server-timing: ' + where + ' sent Server-Timing "' + header + '"' +
        (entries.length === 0 ? ' with no parseable entries' : ' without ' + missing.join(', ')) +
        '. Expected: ' + (names.length ? names.join(', ') : 'at least one entry') + '.'
    );
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Load phases
// ---------------------------------------------------------------------------
//
// tagPhase() sets a VU-level "phase" tag at the start of an iteration. k6 adds
// VU tags to every sample emitted afterwards, http_req_duration and
// server_timing included, so warm-up can be filtered out later.
//
// The phase comes from the running scenario's own stages (read back through
// k6/execution: exec.test.options.scenarios[name].stages and
// exec.scenario.startTime), or from explicit time ranges for executors
// without stages.

export var PHASES = { WARMUP: 'warmup', RAMP_UP: 'ramp-up', SUSTAIN: 'sustain', RAMP_DOWN: 'ramp-down' };

var UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

/**
 * Parses a k6 duration ("1m30s", "500ms", "2h", "1.5s") or a number of
 * milliseconds. Throws on anything else.
 */
export function parseDuration(value) {
  if (typeof value === 'number' && isFinite(value) && value >= 0) return value;
  var s = String(value === undefined || value === null ? '' : value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s) * 1000; // bare number: seconds, as k6 reads it
  var re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  var total = 0;
  var consumed = 0;
  var m;
  while ((m = re.exec(s)) !== null) {
    if (m.index !== consumed) break;
    total += parseFloat(m[1]) * UNIT_MS[m[2]];
    consumed = re.lastIndex;
  }
  if (!s || consumed !== s.length) throw new Error('k6-server-timing: cannot read duration "' + value + '"');
  return total;
}

/**
 * Labels each stage. A stage that raises the target is ramp-up, one that
 * keeps it is sustain, one that lowers it is ramp-down. With warmup set to a
 * number, that many leading stages are labelled warmup instead.
 * Returns [{ index, startMs, endMs, target, phase }].
 */
export function classifyStages(stages, options) {
  var opts = options || {};
  var prev = Number(opts.startTarget || 0);
  var warmStages = typeof opts.warmup === 'number' ? opts.warmup : 0;
  var t = 0;
  var out = [];
  for (var i = 0; i < (stages || []).length; i++) {
    var st = stages[i];
    var d = parseDuration(st.duration);
    var target = Number(st.target);
    var phase = target > prev ? PHASES.RAMP_UP : target < prev ? PHASES.RAMP_DOWN : PHASES.SUSTAIN;
    if (i < warmStages) phase = PHASES.WARMUP;
    out.push({ index: i, startMs: t, endMs: t + d, target: target, phase: phase });
    t += d;
    prev = target;
  }
  return out;
}

/**
 * Phase at elapsedMs into a stages-based scenario.
 * options.warmup: number of leading stages, or a duration ("30s") during
 * which everything is warmup. After the last stage (graceful ramp-down) the
 * phase is ramp-down.
 */
export function phaseFromStages(stages, elapsedMs, options) {
  var opts = options || {};
  if (opts.warmup !== undefined && typeof opts.warmup !== 'number') {
    if (elapsedMs < parseDuration(opts.warmup)) return PHASES.WARMUP;
  }
  var list = classifyStages(stages, opts);
  if (list.length === 0) return PHASES.SUSTAIN;
  for (var i = 0; i < list.length; i++) {
    if (elapsedMs < list[i].endMs) return list[i].phase;
  }
  return PHASES.RAMP_DOWN;
}

/**
 * Phase from explicit, consecutive time ranges measured from scenario start:
 *   [{ name: 'warmup', until: '30s' }, { name: 'sustain', until: '5m' }, { name: 'ramp-down' }]
 * A range without until is open-ended. Past the last bounded range: "after".
 */
export function phaseFromRanges(ranges, elapsedMs) {
  for (var i = 0; i < (ranges || []).length; i++) {
    var r = ranges[i];
    if (r.until === undefined || elapsedMs < parseDuration(r.until)) return r.name;
  }
  return 'after';
}

function scenarioConfig() {
  var opts = exec.test && exec.test.options;
  var scenarios = (opts && opts.scenarios) || {};
  return scenarios[exec.scenario.name] || null;
}

/**
 * Current phase of the calling VU.
 *   config.ranges  explicit time ranges (see phaseFromRanges); wins when set
 *   config.warmup  leading stage count, or a duration
 * Executors without stages (constant-vus, constant-arrival-rate, ...) report
 * sustain, or warmup inside a duration warmup. Outside a scenario (setup,
 * teardown) the phase is "setup".
 */
export function currentPhase(config) {
  var cfg = config || {};
  var scenario;
  try {
    scenario = exec.scenario;
  } catch (e) {
    return 'setup';
  }
  if (!scenario || !scenario.startTime) return 'setup';
  var elapsed = Date.now() - scenario.startTime;
  if (cfg.ranges) return phaseFromRanges(cfg.ranges, elapsed);
  var sc = null;
  try {
    sc = scenarioConfig();
  } catch (e) {
    sc = null;
  }
  if (sc && sc.stages && sc.stages.length) {
    // k6 defaults startVUs to 1 (ramping-vus) and startRate to 0
    // (ramping-arrival-rate); null in the options means the same as unset.
    var start;
    if (sc.startVUs !== undefined && sc.startVUs !== null) start = sc.startVUs;
    else if (sc.startRate !== undefined && sc.startRate !== null) start = sc.startRate;
    else start = sc.executor === 'ramping-arrival-rate' ? 0 : 1;
    return phaseFromStages(sc.stages, elapsed, { warmup: cfg.warmup, startTarget: start });
  }
  if (cfg.warmup !== undefined && typeof cfg.warmup !== 'number' && elapsed < parseDuration(cfg.warmup)) {
    return PHASES.WARMUP;
  }
  return PHASES.SUSTAIN;
}

/**
 * Computes the current phase and stores it as a VU tag (default "phase"), so
 * every later sample from this VU carries it. Call it first thing in the
 * default function. Returns the phase.
 */
export function tagPhase(config) {
  var cfg = config || {};
  var phase = currentPhase(cfg);
  var tagName = cfg.tag || 'phase';
  var vu = exec.vu;
  if (vu && vu.metrics && vu.metrics.tags) vu.metrics.tags[tagName] = phase;
  else if (vu && vu.tags) vu.tags[tagName] = phase;
  return phase;
}

// ---------------------------------------------------------------------------
// End-of-test summary
// ---------------------------------------------------------------------------
//
// handleSummary(data) only receives aggregates: one entry per metric, plus
// one per submetric that a threshold names. A split by route or group has to
// be asked for up front, so serverTimingThresholds() writes threshold keys
// with empty criteria (they never fail, they only create submetrics) and
// withServerTimingSummary() adds them, plus the percentiles, to options.

export var SUMMARY_TREND_STATS = ['avg', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'count'];

/**
 * Threshold keys that make k6 keep server_timing per timing name, and per
 * timing name x route (`name` tag) and x group, for handleSummary.
 *   cfg { names: ['app','db'], routes: ['GET /users/:id'], groups: ['::checkout'] }
 * Tag values cannot contain "," or "}" (k6 submetric syntax).
 */
export function serverTimingThresholds(cfg) {
  var c = cfg || {};
  var names = c.names || [];
  var out = {};
  for (var i = 0; i < names.length; i++) {
    var n = names[i];
    out[METRIC_NAME + '{' + TIMING_TAG + ':' + n + '}'] = [];
    var routes = c.routes || [];
    for (var r = 0; r < routes.length; r++) out[METRIC_NAME + '{' + TIMING_TAG + ':' + n + ',name:' + routes[r] + '}'] = [];
    var groups = c.groups || [];
    for (var g = 0; g < groups.length; g++) out[METRIC_NAME + '{' + TIMING_TAG + ':' + n + ',group:' + groups[g] + '}'] = [];
  }
  return out;
}

/**
 * Returns a copy of k6 options with the submetric thresholds above merged in
 * and summaryTrendStats set to include p(50), p(90), p(95), p(99) and max.
 * Existing thresholds win.
 */
export function withServerTimingSummary(options, cfg) {
  var o = {};
  var src = options || {};
  var keys = Object.keys(src);
  for (var i = 0; i < keys.length; i++) o[keys[i]] = src[keys[i]];
  var th = serverTimingThresholds(cfg);
  var merged = {};
  var tk = Object.keys(th);
  for (var j = 0; j < tk.length; j++) merged[tk[j]] = th[tk[j]];
  var existing = src.thresholds || {};
  var ek = Object.keys(existing);
  for (var k = 0; k < ek.length; k++) merged[ek[k]] = existing[ek[k]];
  o.thresholds = merged;
  var stats = (src.summaryTrendStats || []).slice();
  for (var s = 0; s < SUMMARY_TREND_STATS.length; s++) {
    if (stats.indexOf(SUMMARY_TREND_STATS[s]) === -1) stats.push(SUMMARY_TREND_STATS[s]);
  }
  o.summaryTrendStats = stats;
  return o;
}

/** Splits "metric{a:1,b:2}" into { base: 'metric', tags: { a: '1', b: '2' } }. */
export function parseMetricKey(key) {
  var open = key.indexOf('{');
  if (open === -1 || key.charAt(key.length - 1) !== '}') return { base: key, tags: {} };
  var tags = {};
  var parts = key.slice(open + 1, -1).split(',');
  for (var i = 0; i < parts.length; i++) {
    var colon = parts[i].indexOf(':');
    if (colon === -1) continue;
    tags[parts[i].slice(0, colon).trim()] = parts[i].slice(colon + 1).trim();
  }
  return { base: key.slice(0, open), tags: tags };
}

function fmtMs(v) {
  return typeof v === 'number' && isFinite(v) ? v.toFixed(2) : '-';
}

function pad(s, w, right) {
  s = String(s);
  while (s.length < w) s = right ? ' ' + s : s + ' ';
  return s;
}

/**
 * Collects summary rows: [{ timing, group, name, count, p50, p90, p95, p99, max }]
 * from server_timing{timing:...} submetrics and per-name Trends. Per-name
 * Trends made by createServerTimingMetrics in this script are recognised by
 * their metric name whatever their prefix; other metrics that start with
 * options.prefix (default "server_timing_") are read as per-name Trends too.
 */
export function serverTimingSummaryRows(data, options) {
  var opts = options || {};
  var prefix = opts.prefix !== undefined ? opts.prefix : DEFAULT_PREFIX;
  var metrics = (data && data.metrics) || {};
  var byKey = {};
  var keys = Object.keys(metrics).sort();
  for (var i = 0; i < keys.length; i++) {
    var parsed = parseMetricKey(keys[i]);
    var timing;
    var fromGeneric = false;
    if (parsed.base === METRIC_NAME) {
      if (!parsed.tags[TIMING_TAG]) continue;
      timing = parsed.tags[TIMING_TAG];
      fromGeneric = true;
    } else if (timingByMetric[parsed.base] !== undefined) {
      timing = timingByMetric[parsed.base];
    } else if (parsed.base.indexOf(prefix) === 0 && parsed.base !== MISSING_METRIC_NAME && parsed.base !== INVALID_METRIC_NAME) {
      timing = parsed.base.slice(prefix.length);
    } else {
      continue;
    }
    var m = metrics[keys[i]];
    if (!m || m.type !== 'trend' || !m.values || !m.values.count) continue;
    var v = m.values;
    var row = {
      timing: timing,
      group: parsed.tags.group !== undefined ? parsed.tags.group : '(all)',
      name: parsed.tags.name !== undefined ? parsed.tags.name : '(all)',
      count: v.count,
      p50: v['p(50)'] !== undefined ? v['p(50)'] : v.med,
      p90: v['p(90)'],
      p95: v['p(95)'],
      p99: v['p(99)'],
      max: v.max,
    };
    // server_timing{timing:ext-api} and server_timing_ext_api are the same
    // series; key on the sanitised name and keep the original spelling.
    var id = metricNameFor(row.timing, '') + '\u0000' + row.group + '\u0000' + row.name;
    if (!byKey[id] || fromGeneric) byKey[id] = row;
  }
  var rows = [];
  var ids = Object.keys(byKey);
  for (var k = 0; k < ids.length; k++) rows.push(byKey[ids[k]]);
  rows.sort(function (a, b) {
    if (a.timing !== b.timing) return a.timing < b.timing ? -1 : 1;
    if (a.group !== b.group) return a.group === '(all)' ? -1 : b.group === '(all)' ? 1 : a.group < b.group ? -1 : 1;
    if (a.name !== b.name) return a.name === '(all)' ? -1 : b.name === '(all)' ? 1 : a.name < b.name ? -1 : 1;
    return 0;
  });
  return rows;
}

/**
 * Plain-text table of Server-Timing percentiles for handleSummary:
 *
 *   export function handleSummary(data) {
 *     return { stdout: serverTimingTextSummary(data) };
 *   }
 */
export function serverTimingTextSummary(data, options) {
  var rows = serverTimingSummaryRows(data, options);
  var header = ['timing', 'group', 'name', 'count', 'p50', 'p90', 'p95', 'p99', 'max'];
  var numeric = { count: 1, p50: 1, p90: 1, p95: 1, p99: 1, max: 1 };
  var cells = [header];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    cells.push([
      r.timing,
      r.group === '' ? '(root)' : r.group,
      r.name,
      r.count === undefined ? '-' : String(r.count),
      fmtMs(r.p50),
      fmtMs(r.p90),
      fmtMs(r.p95),
      fmtMs(r.p99),
      fmtMs(r.max),
    ]);
  }
  var widths = [];
  for (var c = 0; c < header.length; c++) {
    var w = 0;
    for (var j = 0; j < cells.length; j++) if (cells[j][c].length > w) w = cells[j][c].length;
    widths.push(w);
  }
  var lines = ['Server-Timing (ms)'];
  for (var l = 0; l < cells.length; l++) {
    var parts = [];
    for (var c2 = 0; c2 < header.length; c2++) parts.push(pad(cells[l][c2], widths[c2], numeric[header[c2]] === 1));
    lines.push('  ' + parts.join('  ').replace(/\s+$/, ''));
  }
  if (rows.length === 0) lines.push('  no server_timing samples (call trackServerTiming(res) after each request)');
  var missing = data && data.metrics && data.metrics[MISSING_METRIC_NAME];
  if (missing && missing.values && typeof missing.values.rate === 'number') {
    lines.push('  responses without Server-Timing: ' + (missing.values.rate * 100).toFixed(2) + '%');
  }
  return lines.join('\n') + '\n';
}
