import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { buildReport, renderMarkdown, DEFAULTS } from './report.js';
import { parseDurationMs } from './stats.js';
import { loadCapacity, capacityCollector, renderCapacity } from './capacity.js';
import { loadBaseline, compareReports, renderComparison } from './compare.js';
import type { Format, ReadOptions } from './read.js';
import type { ReportOptions } from './report.js';

export interface CliArgs {
  help?: boolean;
  input?: string;
  jsonOut?: string;
  mdOut?: string;
  compare?: string;
  capacity?: string;
  report?: Required<Omit<ReportOptions, 'missingMetric' | 'format' | 'onKeptSample'>> & { format: ReadOptions['format'] };
}

export interface CliIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

interface CliValues {
  json?: string;
  md?: string;
  compare?: string;
  capacity?: string;
  'exclude-phase'?: string[];
  warmup?: string;
  'route-tag'?: string;
  'max-routes'?: string;
  'phase-tag'?: string;
  'timing-tag'?: string;
  metric?: string;
  'no-total'?: boolean;
  format?: string;
  help?: boolean;
}

export const USAGE = `Usage: k6-server-timing report <k6-output> [options]

Reads k6 output written with --out json=<file> (NDJSON, optionally .gz) or
--out csv=<file> and reports Server-Timing percentiles per timing name, route
and load phase.

Options:
  --json <file>            write the report as JSON
  --md <file>              write the Markdown report to a file (default: stdout)
  --compare <report.json>  show changes against an earlier --json report
  --capacity <file.csv>    timestamp,value series (e.g. instance count);
                           adds percentiles per timing and capacity level
  --exclude-phase <name>   leave out samples whose phase tag is <name>;
                           repeatable (default: warmup; "none" keeps all)
  --warmup <duration>      also leave out the first <duration> of the run,
                           e.g. 30s or 1m30s, counted from the first sample
  --route-tag <tag>        tag that identifies the route (default: name)
  --max-routes <n>         distinct routes to report; later ones are folded
                           into "(other)" with a warning (default: 1000)
  --phase-tag <tag>        tag that holds the phase (default: phase)
  --timing-tag <tag>       tag that holds the timing name (default: timing)
  --metric <name>          Trend metric with the timings (default: server_timing)
  --no-total               leave http_req_duration out of the tables
  --format <json|csv>      input format (default: detected)
  -h, --help               show this help
`;

export class UsageError extends Error {}

export function parseCli(argv: string[]): CliArgs {
  const { values: rawValues, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'string' },
      md: { type: 'string' },
      compare: { type: 'string' },
      capacity: { type: 'string' },
      'exclude-phase': { type: 'string', multiple: true },
      warmup: { type: 'string' },
      'route-tag': { type: 'string' },
      'max-routes': { type: 'string' },
      'phase-tag': { type: 'string' },
      'timing-tag': { type: 'string' },
      metric: { type: 'string' },
      'no-total': { type: 'boolean' },
      format: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const values = rawValues as CliValues;
  if (values.help) return { help: true };
  const [command, input, ...rest] = positionals;
  if (command !== 'report') throw new UsageError(command ? `unknown command "${command}"` : 'missing command');
  if (!input) throw new UsageError('missing the k6 output file');
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
  if (values.format && !['json', 'csv'].includes(values.format)) throw new UsageError('--format must be json or csv');
  let excludePhases = DEFAULTS.excludePhases;
  if (values['exclude-phase']) {
    excludePhases = values['exclude-phase'].flatMap((p) => p.split(',')).map((p) => p.trim()).filter(Boolean);
    if (excludePhases.includes('none')) excludePhases = [];
  }
  let warmupMs = 0;
  if (values.warmup !== undefined) {
    try {
      warmupMs = parseDurationMs(values.warmup);
    } catch (e) {
      throw new UsageError('--warmup: ' + (e as Error).message);
    }
  }
  let maxRoutes = DEFAULTS.maxRoutes;
  if (values['max-routes'] !== undefined) {
    maxRoutes = Number(values['max-routes']);
    if (!Number.isInteger(maxRoutes) || maxRoutes < 1) throw new UsageError('--max-routes must be a whole number of at least 1');
  }
  return {
    input,
    jsonOut: values.json,
    mdOut: values.md,
    compare: values.compare,
    capacity: values.capacity,
    report: {
      excludePhases,
      warmupMs,
      routeTag: values['route-tag'] || DEFAULTS.routeTag,
      maxRoutes,
      phaseTag: values['phase-tag'] || DEFAULTS.phaseTag,
      timingTag: values['timing-tag'] || DEFAULTS.timingTag,
      metric: values.metric || DEFAULTS.metric,
      includeTotal: !values['no-total'],
      format: values.format as Format | undefined,
    },
  };
}

export async function run(argv: string[], io: CliIo = { stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCli(argv);
  } catch (e) {
    io.stderr.write(`k6-server-timing: ${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.stdout.write(USAGE);
    return 0;
  }
  try {
    const baseline = args.compare ? await loadBaseline(args.compare) : null;
    const capacity = args.capacity ? capacityCollector(await loadCapacity(args.capacity)) : null;
    const report = await buildReport(args.input!, { ...args.report, onKeptSample: capacity ? capacity.onKeptSample : undefined });
    for (const w of report.warnings) io.stderr.write(`k6-server-timing: warning: ${w}\n`);
    let md = renderMarkdown(report);
    if (capacity) {
      report.capacity = capacity.result();
      md += '\n' + renderCapacity(report.capacity);
    }
    if (baseline) {
      const comparison = compareReports(report, baseline);
      md += '\n' + renderComparison(comparison);
      report.comparison = comparison;
    }
    if (args.jsonOut) await writeFile(args.jsonOut, JSON.stringify(report, null, 2) + '\n');
    if (args.mdOut) await writeFile(args.mdOut, md);
    else io.stdout.write(md);
    return 0;
  } catch (caught) {
    const e = caught as NodeErrorLike;
    io.stderr.write(`k6-server-timing: ${e.code === 'ENOENT' ? `no such file: ${e.path}` : e.message}\n`);
    return 1;
  }
}
