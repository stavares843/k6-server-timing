// Streaming readers for k6 `--out json` (NDJSON) and `--out csv` output.
// Lines are read one at a time, so file size is bounded by disk, not memory.

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

/**
 * Converts a k6 timestamp to epoch milliseconds.
 * Numbers (or numeric strings) are read by magnitude: seconds (k6 csv
 * default), milliseconds, microseconds or nanoseconds. Strings are RFC 3339,
 * with any number of fractional digits. Returns NaN when unreadable.
 */
export function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return NaN;
  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    if (n < 1e11) return n * 1000;
    if (n < 1e14) return n;
    if (n < 1e17) return n / 1e3;
    return n / 1e6;
  }
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(String(value).trim());
  if (!m) return NaN;
  const frac = m[3] ? Number('0.' + m[3]) * 1000 : 0;
  let zone = m[4] || 'Z';
  if (zone !== 'Z' && zone !== 'z' && !zone.includes(':')) zone = zone.slice(0, 3) + ':' + zone.slice(3);
  const base = Date.parse(`${m[1]}T${m[2]}${zone.toUpperCase()}`);
  return Number.isNaN(base) ? NaN : base + frac;
}

/** Splits one CSV line (RFC 4180 quoting, no embedded newlines). */
export function parseCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field);
  return out;
}

/** Reads the k6 csv extra_tags column: "timing=db&phase=sustain". */
export function parseExtraTags(value) {
  const tags = {};
  if (!value) return tags;
  for (const part of value.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) tags[part] = '';
    else tags[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return tags;
}

const CSV_FIXED = new Set(['metric_name', 'timestamp', 'metric_value', 'extra_tags', 'metadata']);

/** Builds a row reader from the k6 csv header line. */
export function csvRowReader(headerLine) {
  const cols = parseCsvLine(headerLine).map((c) => c.trim());
  const idx = (name) => cols.indexOf(name);
  const iName = idx('metric_name');
  const iTime = idx('timestamp');
  const iValue = idx('metric_value');
  const iExtra = idx('extra_tags');
  if (iName === -1 || iTime === -1 || iValue === -1) {
    throw new Error('not a k6 csv file: the header needs metric_name, timestamp and metric_value');
  }
  const tagCols = cols.map((c, i) => (CSV_FIXED.has(c) ? -1 : i)).filter((i) => i !== -1);
  return (line) => {
    const f = parseCsvLine(line);
    if (f.length < 3) return null;
    const tags = {};
    for (const i of tagCols) if (f[i] !== undefined && f[i] !== '') tags[cols[i]] = f[i];
    if (iExtra !== -1) Object.assign(tags, parseExtraTags(f[iExtra]));
    return { metric: f[iName], time: parseTimestamp(f[iTime]), value: Number(f[iValue]), tags };
  };
}

/** Reads one k6 NDJSON line. Returns null for anything that is not a Point. */
export function parseJsonLine(line) {
  const obj = JSON.parse(line);
  if (!obj || obj.type !== 'Point' || !obj.data) return null;
  return {
    metric: obj.metric,
    time: parseTimestamp(obj.data.time),
    value: Number(obj.data.value),
    tags: obj.data.tags || {},
  };
}

async function isGzip(path) {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

/**
 * Streams samples from a k6 output file and calls onSample({ metric, time,
 * value, tags }) for each sample of a wanted metric.
 *
 *   options.metrics  iterable of metric names to keep (default: all)
 *   options.format   'json' | 'csv' (default: detected from the first line)
 *
 * gzip input (k6 writes it for --out json=file.gz) is detected by magic bytes.
 * A gzip stream that ends early or is corrupt stops the read where it breaks;
 * the samples before that are kept and stats.truncated holds the zlib error
 * message (null otherwise).
 * Returns { format, lines, samples, malformed, truncated }.
 */
export async function readSamples(path, options, onSample) {
  const wanted = options && options.metrics ? new Set(options.metrics) : null;
  let format = options && options.format;
  const gzip = await isGzip(path); // also fails fast when the file is missing
  let stream = createReadStream(path);
  if (gzip) {
    const gunzip = createGunzip();
    stream.on('error', (e) => gunzip.destroy(e));
    stream = stream.pipe(gunzip);
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  const needles = wanted ? [...wanted].map((m) => `"metric":"${m}"`) : null;
  let csvRow = null;
  const stats = { format: null, lines: 0, samples: 0, malformed: 0, truncated: null };

  try {
    for await (const raw of rl) {
      const line = raw.trim();
      stats.lines++;
      if (!line) continue;
      if (!format) format = line.startsWith('{') ? 'json' : 'csv';
      if (format === 'csv' && !csvRow) {
        csvRow = csvRowReader(line);
        continue;
      }
      let sample;
      try {
        if (format === 'json') {
          // Cheap shape check first, so a cut or garbled line is counted as
          // malformed even when it does not mention a wanted metric.
          if (line.charCodeAt(0) !== 123 || line.charCodeAt(line.length - 1) !== 125) {
            stats.malformed++;
            continue;
          }
          if (needles && !needles.some((n) => line.includes(n))) continue;
          sample = parseJsonLine(line);
        } else {
          sample = csvRow(line);
        }
      } catch {
        stats.malformed++;
        continue;
      }
      if (!sample) continue;
      if (wanted && !wanted.has(sample.metric)) continue;
      if (!Number.isFinite(sample.value) || !Number.isFinite(sample.time)) {
        stats.malformed++;
        continue;
      }
      stats.samples++;
      onSample(sample);
    }
  } catch (e) {
    // A gzip file cut short (a k6 run killed mid-write, a partial copy) ends
    // in a zlib error. Everything before it is still good data: keep it and
    // let the caller warn, rather than losing the whole run.
    if (!gzip || !e || typeof e.code !== 'string' || !e.code.startsWith('Z_')) throw e;
    stats.truncated = e.message;
  }
  stats.format = format || 'json';
  return stats;
}
