# k6-server-timing

Split k6 response times into app, database and upstream time, using the W3C
[`Server-Timing`](https://www.w3.org/TR/server-timing/) header your server
already knows how to send.

![Terminal animation of k6-server-timing running](https://raw.githubusercontent.com/stavares843/k6-server-timing/main/docs/k6-server-timing.gif)

- A **k6 module** (one self-contained file, k6 built-ins only) that parses the
  header, records each timing as a k6 Trend, tags requests by load phase,
  aborts a run whose server does not send the header, and prints a
  percentile table at the end of the test.
- A **Node CLI** that streams k6 `--out json` or `--out csv` output and writes
  Markdown and JSON reports per timing name, route and phase, with optional
  run-to-run comparison and a join against a capacity series (instance
  count, pool size).

## The problem

k6 reports one number per request: `http_req_duration`. When p95 goes from
180 ms to 400 ms under load, that number cannot say whether the database,
an upstream API or the app itself got slower.

Servers can report that split per request in a standard header:

```
Server-Timing: app;dur=53.9, db;dur=8.7;desc="Primary", cache;desc=hit
```

k6 ignores it, so every team that wants the split writes the same parsing,
metric and reporting code again. This package is that code, written once
against the spec.

## Emit the header

### Express

```js
// Collect timings per request and write them just before the headers go out.
app.use((req, res, next) => {
  const start = performance.now();
  res.locals.timings = [];
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    const parts = res.locals.timings.map((t) => `${t.name};dur=${t.dur.toFixed(1)}`);
    parts.unshift(`app;dur=${(performance.now() - start).toFixed(1)}`);
    if (!res.headersSent) res.setHeader('Server-Timing', parts.join(', '));
    return writeHead.apply(this, args);
  };
  next();
});

// Wrap anything worth measuring.
async function timed(res, name, fn) {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    const prev = res.locals.timings.find((t) => t.name === name);
    const dur = performance.now() - t0;
    if (prev) prev.dur += dur; // several queries add up to one db entry
    else res.locals.timings.push({ name, dur });
  }
}

app.get('/users/:id', async (req, res) => {
  const user = await timed(res, 'db', () => db.users.find(req.params.id));
  const score = await timed(res, 'api', () => fetch(`${SCORING}/users/${user.id}`).then((r) => r.json()));
  res.json({ ...user, score });
});
```

### Rails 7 and later

Built in: `ActionDispatch::ServerTiming` turns ActiveSupport notifications
into the header. It is on in development; turn it on where you load test:

```ruby
# config/environments/staging.rb
config.server_timing = true
```

The names are notification names such as `sql.active_record`,
`process_action.action_controller` and `render_template.action_view`. They
work as they are; `createServerTimingMetrics(['sql.active_record'])` creates
`server_timing_sql_active_record`.

### Anything else

The format is `name;dur=<ms>;desc="<text>"`, entries separated by commas, or
sent as several `Server-Timing` header lines. Most frameworks have a
middleware or a two-line equivalent of the Express example. Things to know:

- Entries do not nest. If `app` includes `db`, say so in your dashboards; do
  not add them up.
- The header shows internals (query time, upstream names). Send it only in
  test environments, or only when a request carries a header your load test
  sets.
- Proxies and CDNs may drop it or add their own entries. `requireServerTiming`
  (below) catches the first case before a run starts.

## k6 usage

### Getting the module

k6 does not read `node_modules`, so import the file directly. Either by URL,
pinned to a version:

```js
import { trackServerTiming } from 'https://raw.githubusercontent.com/stavares843/k6-server-timing/v0.1.0/k6/index.js';
// or, from December 8, 2026:
import { trackServerTiming } from 'https://cdn.jsdelivr.net/npm/k6-server-timing@0.1.0/k6/index.js';
```

Not on npm yet: the first npm release is on December 8, 2026. The GitHub URL
works now; the jsDelivr URL works from that date.

or copied next to your script, which keeps runs offline and reviewable:

```sh
npm install --save-dev github:stavares843/k6-server-timing
cp node_modules/k6-server-timing/k6/index.js load/k6-server-timing.js
```

```js
import { trackServerTiming } from './k6-server-timing.js';
```

Types for editors are in `k6/index.d.ts` (`k6-server-timing/k6`).

### A full script

```js
import http from 'k6/http';
import { group } from 'k6';
import {
  createServerTimingMetrics,
  requireServerTiming,
  serverTimingTextSummary,
  tagPhase,
  trackServerTiming,
  withServerTimingSummary,
} from './k6-server-timing.js';

const BASE = __ENV.BASE_URL;

// Optional: one Trend per known name, shown in the default k6 summary.
createServerTimingMetrics(['app', 'db', 'api']);

export const options = withServerTimingSummary(
  {
    stages: [
      { duration: '1m', target: 20 }, // warm-up
      { duration: '2m', target: 50 }, // ramp-up
      { duration: '10m', target: 50 }, // sustain
      { duration: '1m', target: 0 }, // ramp-down
    ],
    thresholds: {
      'server_timing{timing:db}': ['p(95)<50'],
    },
  },
  // submetrics for the end-of-test table
  { names: ['app', 'db', 'api'], routes: ['GET /users/:id'], groups: ['::checkout'] }
);

export function setup() {
  // Abort now rather than after 14 minutes of empty db and api columns.
  requireServerTiming(`${BASE}/users/1`, {}, { names: ['app', 'db'] });
}

export default function () {
  tagPhase({ warmup: 1 }); // first stage is warm-up

  const params = { tags: { name: 'GET /users/:id' } };
  const res = http.get(`${BASE}/users/${Math.ceil(Math.random() * 1000)}`, params);
  trackServerTiming(res, params); // same tags, so timings line up with http_req_duration

  group('checkout', () => {
    const p = { tags: { name: 'POST /orders' } };
    trackServerTiming(http.post(`${BASE}/orders`, '{}', p), p);
  });
}

export function handleSummary(data) {
  return { stdout: serverTimingTextSummary(data) };
}
```

Returning `stdout` from `handleSummary` replaces k6's own summary. To keep
both, print k6's with the `textSummary` helper from k6's jslib (fetch it, or
copy it locally) and append this table.

### API

| Function | What it does |
| --- | --- |
| `parseServerTiming(value)` | Parses a header value, or an array of header lines, into `{ name, duration, description, hasDuration, validDuration, params }[]`. Never throws. |
| `trackServerTiming(res, { tags, repeated })` | Records one sample per timing name that has a `dur` into `server_timing{timing:<name>}` (and the per-name Trend if one exists), `server_timing_missing` (1 or 0), and `server_timing_invalid` for each entry with a bad `dur`. Returns the entries. |
| `createServerTimingMetrics(names, { prefix })` | Init context only. One Trend per name, `server_timing_<name>` (or `<prefix><name>`). `trackServerTiming` and the summary find these Trends by timing name, so the prefix is given here only. |
| `requireServerTiming(url, params, { names, method, body })` | For `setup()`. One request; `exec.test.abort()` with a clear message if the header is absent or lacks a name. k6 exits with code 108. |
| `tagPhase(config)` / `currentPhase(config)` | Sets (or returns) the VU's `phase` tag: `warmup`, `ramp-up`, `sustain`, `ramp-down`. |
| `withServerTimingSummary(options, cfg)` / `serverTimingThresholds(cfg)` | Adds the submetrics and percentiles `handleSummary` needs. |
| `serverTimingTextSummary(data)` / `serverTimingSummaryRows(data)` | The end-of-test table, as text or rows. |
| `parseDuration`, `classifyStages`, `phaseFromStages`, `phaseFromRanges` | The pure functions behind phase tagging. |

Parsing follows the spec: entries are split on commas outside quoted
strings; `desc` may be quoted with `\"` escapes; parameter names are
case-insensitive and only their first occurrence counts; a missing `dur` is
`0` with `hasDuration: false`; a `dur` that is empty or not a number is `0`
with `validDuration: false`; a malformed entry is skipped and parsing resumes
at the next comma. `trackServerTiming` does not record an entry whose `dur`
is empty, not a number or negative: it adds 1 to the
`server_timing_invalid{timing:<name>}` Counter instead, so a broken
instrumentation shows up as a count rather than as fast 0 ms samples. k6 joins
repeated response headers with `", "`, which is the header's own list
separator, so two `Server-Timing` lines parse the same as one.

### Repeated names in one response

A server may send the same name more than once, for example one `db` entry
per query: `db;dur=1, db;dur=2, db;dur=3`. By default `trackServerTiming`
adds them up and records one `db` sample of 6 for that response, so the
sample count of every timing stays equal to the request count and the
percentiles are per request. `{ repeated: 'max' }` records the largest entry
(3) instead, and `{ repeated: 'each' }` records every entry (1, 2 and 3),
which gives per-query percentiles but a count of three per request.

### How metrics get registered (init context)

k6 creates metrics only in the init context. `new Trend('x')` inside
`default()` throws `metrics must be declared in the init context`, so a
timing name first seen in a response cannot get a metric of its own at that
point. The module therefore does two things:

1. At import time (which is init context) it creates **one** Trend,
   `server_timing`, and records every entry into it with a `timing` tag.
   Every name is captured, including ones nobody listed. Thresholds,
   outputs and the CLI all split on that tag:
   `server_timing{timing:db}`.
2. `createServerTimingMetrics(['app', 'db'])`, called at the top level of
   your script, adds a separate Trend per name you know up front. These show
   up in k6's default summary without any thresholds. Called anywhere else
   with a new name, it throws an error that says where to move it.

The alternative, requiring a names list and dropping everything else, loses
exactly the timings you did not expect, which are often the interesting ones.

Because these are ordinary k6 Trends, they go to every k6 output too:
InfluxDB, Prometheus remote write, Grafana Cloud, with the `timing` tag.

### Phases

`tagPhase()` reads the running scenario's stages back from `k6/execution`
(`exec.test.options.scenarios[name].stages` and `exec.scenario.startTime`)
and labels each stage by what its target does: up is `ramp-up`, flat is
`sustain`, down is `ramp-down`. It works for `ramping-vus` and
`ramping-arrival-rate`, and for the top-level `stages` shortcut.

- `warmup: 1` labels the first stage (or first N) `warmup`.
- `warmup: '45s'` labels everything in the first 45 seconds `warmup`.
- `ranges: [{ name: 'warmup', until: '30s' }, { name: 'steady' }]` uses
  explicit time ranges instead, for executors without stages.

The tag is set on the VU (`exec.vu.metrics.tags`, or `exec.vu.tags` on older
k6), so it lands on every later sample from that VU, `http_req_duration`
included. The CLI leaves `warmup` out by default. Samples from a scenario
whose `exec` function never calls `tagPhase` have no phase tag and are
reported under `(none)`.

### Per-request rows

A VU cannot write files. k6's outputs already write one row per sample, with
tags, so use them:

```sh
k6 run --out json=results.json script.js   # NDJSON, add .gz to compress
k6 run --out csv=results.csv script.js     # timing and phase land in extra_tags
```

Every `server_timing` row carries `timing`, `name`, `group`, `scenario` and
`phase`. That file is what the CLI reads.

## CLI usage

```sh
npx k6-server-timing report results.json
npx k6-server-timing report results.csv --md report.md --json report.json
```

| Option | |
| --- | --- |
| `--json <file>` | Also write the report as JSON (the input for `--compare`). |
| `--md <file>` | Write Markdown to a file instead of stdout. |
| `--exclude-phase <name>` | Phases to leave out, repeatable or comma separated. Default `warmup`; `none` keeps everything. |
| `--warmup <duration>` | Also leave out the first `30s`, `2m`, ... counted from the first load sample. |
| `--route-tag <tag>` | Tag that names the route. Default `name`. |
| `--max-routes <n>` | Distinct routes to report, default 1000. Routes first seen after that are reported as `(other)`, with a warning. |
| `--phase-tag`, `--timing-tag`, `--metric` | For non-default tag or metric names. |
| `--no-total` | Leave `http_req_duration` out. |
| `--compare <report.json>` | Show changes against an earlier `--json` report. |
| `--capacity <file.csv>` | `timestamp,value` series; adds percentiles per capacity level. |

The input is streamed line by line (gzip detected automatically), so file
size is not the constraint; see Limits for memory. A gzip file that ends
early, such as the output of a k6 run that was killed, is reported up to the
point where it breaks, with a "truncated input" warning. Requests made in
`setup()` and `teardown()` are left out. Percentiles use the same method as
k6 (linear interpolation between closest ranks), and the integration test
checks they equal k6's own numbers for the same samples.

### Capacity join

```csv
timestamp,instances
2026-01-01T00:00:05Z,2
2026-01-01T00:00:30Z,4
1767225640,3
```

Timestamps are RFC 3339 or epoch seconds or milliseconds; a timestamp
without a zone (`2026-01-01 00:00:05`) is read as UTC. Rows may be in any
order and only need to exist when the value changes. Each sample takes the
last value at or before its own time. The header is optional; when present it
is the first line that is not blank or a `#` comment, and its second column
names the table. Numeric values are compared as numbers, so `3` and `3.0` are
the same level.

## Example output

From a real k6 run (3 VUs, local server; summary rows trimmed):

```
$ k6 run script.js
Server-Timing (ms)
  timing   group       name            count    p50    p90    p95     p99     max
  app      (all)       (all)             186  22.70  87.20  94.63  100.31  108.70
  app      (all)       GET /users/:id     93   7.40  10.94  11.10   11.48   12.40
  app      (all)       POST /orders       93  71.30  94.64  99.18  101.06  108.70
  app      ::checkout  (all)              93  71.30  94.64  99.18  101.06  108.70
  db       (all)       (all)             186   9.20  22.85  25.47   26.96   27.40
  db       (all)       GET /users/:id     93   6.00   9.08   9.24    9.60    9.60
  db       (all)       POST /orders       93  17.40  25.48  26.44   27.31   27.40
  ext-api  (all)       POST /orders       93  52.00  73.40  75.92   77.64   78.10
  responses without Server-Timing: 33.33%
```

```
$ k6-server-timing report results.json
```

> # Server-Timing report
>
> Source: `results.json` (json), 656 samples used.
> Excluded: phase warmup (121 samples). Times in ms.
> Responses without Server-Timing: 33.33% (82 of 246).
>
> ## By route and timing
>
> | route | timing | count | p50 | p90 | p95 | p99 | max |
> | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
> | GET /users/:id | app | 82 | 7.45 | 10.97 | 11.10 | 11.59 | 12.40 |
> | GET /users/:id | db | 82 | 6.00 | 9.09 | 9.30 | 9.60 | 9.60 |
> | GET /users/:id | http_req_duration | 82 | 7.09 | 10.46 | 10.77 | 15.22 | 18.36 |
> | POST /orders | app | 82 | 71.40 | 93.91 | 98.61 | 101.98 | 108.70 |
> | POST /orders | db | 82 | 17.50 | 25.68 | 26.50 | 27.32 | 27.40 |
> | POST /orders | ext-api | 82 | 52.00 | 72.79 | 75.55 | 77.69 | 78.10 |
> | POST /orders | http_req_duration | 82 | 70.65 | 93.07 | 97.90 | 102.93 | 112.97 |
>
> ## By phase
>
> | route | timing | phase | count | p50 | p90 | p95 | p99 | max |
> | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
> | POST /orders | db | sustain | 61 | 17.40 | 25.70 | 26.50 | 27.06 | 27.30 |
> | POST /orders | db | ramp-down | 21 | 18.40 | 25.30 | 26.40 | 27.20 | 27.40 |
> | ... | | | | | | | | |

With `--compare baseline.json` (on the test fixtures, rows trimmed):

> ## Compared with `baseline.json`
>
> | route | timing | count | p50 | p50 change | p95 | p95 change | p99 | p99 change |
> | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
> | POST /orders | app | 47 | 61.00 | 0.00 (0.0%) | 68.70 | 0.00 (0.0%) | 69.00 | 0.00 (0.0%) |
> | POST /orders | db | 47 | 25.00 | +6.00 (+31.6%) | 29.00 | +7.00 (+31.8%) | 29.00 | +7.00 (+31.8%) |

With `--capacity instances.csv` (test fixtures, rows trimmed):

> ## By instances
>
> | timing | instances | count | p50 | p90 | p95 | p99 | max |
> | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
> | db | 2 | 39 | 6.00 | 27.20 | 28.10 | 29.00 | 29.00 |
> | db | 3 | 39 | 6.00 | 27.20 | 28.10 | 29.00 | 29.00 |
> | db | 4 | 19 | 6.00 | 26.40 | 28.10 | 28.82 | 29.00 |

## Limits

- **You call `trackServerTiming(res)` after each request.** k6 has no hook
  that runs on every response, so requests you do not pass to it are not
  recorded.
- **Pass the request's tags to it as well.** A k6 response does not expose
  the tags of its request. Without `tags.name` the samples get no `name` tag
  at all and a warning is logged once; the CLI reports them under `(none)`.
  The URL is deliberately not used as a fallback: with ids in the path every
  request would be a new tag value, which bloats every k6 output and the
  report.
- **Per-name Trends need their names up front** (init context). Names you did
  not list are still in `server_timing{timing:<name>}`.
- **The `handleSummary` split needs routes and groups up front.**
  `handleSummary` only sees submetrics that a threshold names. Tag values
  cannot contain `,` or `}`. The CLI has no such limit: it reads every tag.
- **Entries without `dur` are not recorded** (for example `cache;desc=hit`).
  `trackServerTiming` returns them, so you can count them with your own
  Counter.
- **"Missing" means no parseable entry**: no header, an empty or malformed
  header, or a failed request (status 0).
- **Phases are computed at the start of each iteration.** An iteration that
  crosses a stage boundary keeps the phase it started in.
- **CLI memory depends on samples and on cardinality.** Each kept sample's
  value stays in memory for exact percentiles: 16 bytes per sample (the
  per-phase group and the all-phases roll-up), up to twice that while arrays
  grow, so ten million samples is roughly 160 to 320 MB. On top of that every
  distinct route x timing x phase group costs about 0.5 to 1 KB even with a
  single sample. A few dozen routes cost nothing worth measuring; a route tag
  holding raw URLs with ids does: 100k distinct URLs measured about 880 MB.
  That is why routes are capped at `--max-routes` (default 1000) and the rest
  are reported as `(other)`.
- **CSV output has 1 second timestamps** by default, which is the resolution
  of `--warmup` and `--capacity` on CSV input. k6 does not escape `&` or `=`
  inside `extra_tags` values. Prefer `--out json` when you can.
- **Server-reported durations are only as good as the server's
  instrumentation.** They are measured on the server's clock, exclude the
  network, and do not nest.
- Tested with k6 v1.0.0-rc1. The module uses `k6/execution`'s `test.options` and
  `vu.metrics.tags`, falling back to `vu.tags`.

## How this compares

- **k6-html-reporter, k6-junit, xk6-dashboard** and similar tools render the
  metrics k6 already has. None of them read response headers, so none can
  show a database or upstream column that was never recorded. They work
  alongside this package: once `server_timing` exists as a metric, they show
  it like any other.
- **k6's built-in outputs** (JSON, CSV, InfluxDB, Prometheus) store whatever
  metrics exist. This package adds the metric; the outputs carry it.
- **A Go extension built with xk6** would be an alternative design: parse
  the header natively and write per-request rows straight to a file or
  database, at the cost of shipping a custom k6 binary. An output extension
  alone would not be enough, since outputs receive metric samples, not
  response headers. The k6 module stays a single plain JavaScript file so it
  runs on the stock k6 binary and in Grafana Cloud k6.

## Development

```sh
npm install
npm run build             # compile src/ to dist/
npm test                  # build, then unit tests, plus the k6 integration test when k6 is installed
npm run test:unit
npm run test:integration  # needs k6 on PATH, or K6_BIN=/path/to/k6
```

The CLI is TypeScript in `src/`, compiled to `dist/` with its declarations, and
the tests run against `dist/`. `k6/index.js` is not compiled: k6 imports it by
URL in its own runtime, so it stays one hand-written JavaScript file with its
`index.d.ts` next to it.

The unit tests import the k6 module under Node, with `k6/*` imports mapped to
small stand-ins in `tests/helpers/k6-stubs/`. The integration test runs real
k6 against a local server that sends random `Server-Timing` values, then
checks that every value arrived, that phases and groups are tagged, and that
the CLI's percentiles equal k6's for the same samples.

## License

MIT
