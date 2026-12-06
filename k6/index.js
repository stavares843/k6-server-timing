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
import { Trend, Rate } from 'k6/metrics';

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
  var n = parseFloat(value);
  return isFinite(n) ? n : 0;
}

function parseOneMetric(cur) {
  var name = cur.token();
  if (!name) return null;
  var metric = { name: name, duration: 0, description: '', hasDuration: false, params: {} };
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
      metric.duration = parseDur(value);
      metric.hasDuration = true;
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
 * Each entry: { name, duration, description, hasDuration, params }.
 * duration is 0 and hasDuration false when no dur param was sent, matching
 * the browser PerformanceServerTiming defaults. Parameter names are compared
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
// too late to get a metric of its own. Two metrics are created here, at import
// time, which is init context:
//
//   server_timing          Trend, one sample per timing entry, tagged
//                          timing=<name>. Covers every name, including ones
//                          nobody listed up front.
//   server_timing_missing  Rate, 1 for a response with no usable header,
//                          0 otherwise.
//
// createServerTimingMetrics(['app', 'db']) can add one Trend per known name
// (server_timing_app, server_timing_db), which shows up in the default k6
// summary without thresholds. It must also run in init context.

export var METRIC_NAME = 'server_timing';
export var MISSING_METRIC_NAME = 'server_timing_missing';
export var TIMING_TAG = 'timing';
export var DEFAULT_PREFIX = 'server_timing_';

export var serverTimingTrend = new Trend(METRIC_NAME, true);
export var serverTimingMissing = new Rate(MISSING_METRIC_NAME);

var registered = {};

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
    if (full === METRIC_NAME || full === MISSING_METRIC_NAME) {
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
    out[names[i]] = trend;
  }
  return out;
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
 *   options  { tags, prefix }
 *            tags    added to every sample. Pass the same `name` tag you gave
 *                    the request so timings and http_req_duration line up;
 *                    when absent, the request URL is used, as k6 does.
 *            prefix  prefix of the per-name metrics created with
 *                    createServerTimingMetrics (default "server_timing_").
 *
 * Every entry with a dur goes to server_timing{timing:<name>}, and also to
 * the per-name Trend when one was created. Entries without dur (for example
 * cache;desc=hit) are returned but not recorded. Returns the parsed entries.
 */
export function trackServerTiming(res, options) {
  var opts = options || {};
  var prefix = opts.prefix !== undefined ? opts.prefix : DEFAULT_PREFIX;
  var tags = copyTags(opts.tags);
  if (tags.name === undefined && res && res.request && res.request.url) tags.name = res.request.url;

  var entries = parseServerTiming(getServerTimingHeader(res && res.headers));
  if (entries.length === 0) {
    serverTimingMissing.add(1, tags);
    return entries;
  }
  serverTimingMissing.add(0, tags);

  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (!e.hasDuration || !isFinite(e.duration) || e.duration < 0) continue;
    var sampleTags = copyTags(tags);
    sampleTags[TIMING_TAG] = e.name;
    serverTimingTrend.add(e.duration, sampleTags);
    var own = registered[metricNameFor(e.name, prefix)];
    if (own) own.add(e.duration, tags);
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
