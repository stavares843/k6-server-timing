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
