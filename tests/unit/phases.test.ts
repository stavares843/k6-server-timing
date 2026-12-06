import test from 'node:test';
import assert from 'node:assert/strict';
import { state, resetState } from '../helpers/k6-stubs/state.js';
import {
  parseDuration,
  classifyStages,
  phaseFromStages,
  phaseFromRanges,
  currentPhase,
  tagPhase,
} from '../../k6/index.js';

const stages = [
  { duration: '30s', target: 10 },
  { duration: '1m', target: 50 },
  { duration: '5m', target: 50 },
  { duration: '30s', target: 0 },
];

test('parseDuration reads k6 durations', () => {
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('1m30s'), 90000);
  assert.equal(parseDuration('1h2m3s'), 3723000);
  assert.equal(parseDuration('1.5s'), 1500);
  assert.equal(parseDuration('10'), 10000);
  assert.equal(parseDuration(250), 250);
  for (const bad of ['', 'abc', '5x', '1m 2s', 's5', '-1s', null]) {
    assert.throws(() => parseDuration(bad), /cannot read duration/, String(bad));
  }
});

test('classifyStages labels by target direction', () => {
  assert.deepEqual(
    classifyStages(stages).map((s) => [s.phase, s.startMs, s.endMs]),
    [
      ['ramp-up', 0, 30000],
      ['ramp-up', 30000, 90000],
      ['sustain', 90000, 390000],
      ['ramp-down', 390000, 420000],
    ]
  );
});

test('classifyStages with a warmup stage count and a start target', () => {
  assert.deepEqual(
    classifyStages(stages, { warmup: 1 }).map((s) => s.phase),
    ['warmup', 'ramp-up', 'sustain', 'ramp-down']
  );
  assert.deepEqual(
    classifyStages([{ duration: '1m', target: 10 }], { startTarget: 10 }).map((s) => s.phase),
    ['sustain']
  );
});

test('phaseFromStages at boundaries', () => {
  assert.equal(phaseFromStages(stages, 0, { warmup: 1 }), 'warmup');
  assert.equal(phaseFromStages(stages, 29999, { warmup: 1 }), 'warmup');
  assert.equal(phaseFromStages(stages, 30000, { warmup: 1 }), 'ramp-up');
  assert.equal(phaseFromStages(stages, 90000), 'sustain');
  assert.equal(phaseFromStages(stages, 400000), 'ramp-down');
  assert.equal(phaseFromStages(stages, 999999), 'ramp-down');
  assert.equal(phaseFromStages([], 5), 'sustain');
});

test('phaseFromStages with a duration warmup', () => {
  assert.equal(phaseFromStages(stages, 100000, { warmup: '2m' }), 'warmup');
  assert.equal(phaseFromStages(stages, 120000, { warmup: '2m' }), 'sustain');
});

test('phaseFromRanges', () => {
  const ranges = [{ name: 'warmup', until: '30s' }, { name: 'steady', until: '2m' }];
  assert.equal(phaseFromRanges(ranges, 0), 'warmup');
  assert.equal(phaseFromRanges(ranges, 30000), 'steady');
  assert.equal(phaseFromRanges(ranges, 120000), 'after');
  assert.equal(phaseFromRanges([...ranges, { name: 'tail' }], 1e9), 'tail');
});

function atElapsed(ms: number, scenarioCfg?: object) {
  resetState();
  state.exec.scenario = { name: 'load', startTime: Date.now() - ms };
  state.exec.test.options.scenarios = { load: scenarioCfg };
}

test('currentPhase reads the running scenario stages', () => {
  atElapsed(45000, { executor: 'ramping-vus', startVUs: 0, stages });
  assert.equal(currentPhase(), 'ramp-up');
  assert.equal(currentPhase({ warmup: '1m' }), 'warmup');
  atElapsed(200000, { executor: 'ramping-arrival-rate', startRate: 50, stages: [{ duration: '10m', target: 50 }] });
  assert.equal(currentPhase(), 'sustain');
});

test('currentPhase: unset or null startVUs means 1, as in k6', () => {
  const flatAtOne = [{ duration: '1m', target: 1 }];
  for (const startVUs of [undefined, null]) {
    atElapsed(5000, { executor: 'ramping-vus', startVUs, stages: flatAtOne });
    assert.equal(currentPhase(), 'sustain', String(startVUs));
  }
  atElapsed(5000, { executor: 'ramping-vus', startVUs: 0, stages: flatAtOne });
  assert.equal(currentPhase(), 'ramp-up');
  atElapsed(5000, { executor: 'ramping-arrival-rate', startRate: null, stages: flatAtOne });
  assert.equal(currentPhase(), 'ramp-up');
});

test('currentPhase for executors without stages, ranges and setup', () => {
  atElapsed(5000, { executor: 'constant-vus', vus: 5, duration: '1m' });
  assert.equal(currentPhase(), 'sustain');
  assert.equal(currentPhase({ warmup: '10s' }), 'warmup');
  assert.equal(currentPhase({ ranges: [{ name: 'a', until: '1s' }, { name: 'b' }] }), 'b');
  state.exec.scenario = null;
  assert.equal(currentPhase(), 'setup');
});

test('tagPhase sets the VU tag (new and old k6 APIs)', () => {
  atElapsed(1000, { executor: 'ramping-vus', stages });
  assert.equal(tagPhase({ warmup: 1 }), 'warmup');
  assert.equal(state.exec.vu.metrics.tags.phase, 'warmup');
  state.exec.vu = { tags: {} };
  tagPhase({ tag: 'load_phase' });
  assert.equal(state.exec.vu.tags.load_phase, 'ramp-up');
});
