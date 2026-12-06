import test from 'node:test';
import assert from 'node:assert/strict';
import { state, resetState } from '../helpers/k6-stubs/state.js';
import { requireServerTiming } from '../../k6/index.js';

function serve(status: number, headers: Record<string, string>, seen: any[] = []) {
  resetState();
  state.http = (req) => {
    seen.push(req);
    return { status, headers, error: status ? '' : 'dial tcp: connection refused' };
  };
  return seen;
}

test('passes and returns entries when all names are present', () => {
  const seen = serve(200, { 'Server-Timing': 'app;dur=1, db;dur=2' });
  const out = requireServerTiming('http://x/health', { headers: { a: 'b' } }, { names: ['app', 'db'] });
  assert.deepEqual(out.map((e) => e.name), ['app', 'db']);
  assert.equal(state.aborted, null);
  assert.equal(seen[0].method, 'GET');
  assert.deepEqual(seen[0].params, { headers: { a: 'b' } });
});

test('aborts when the header is absent', () => {
  serve(200, { 'Content-Type': 'text/html' });
  assert.throws(() => requireServerTiming('http://x/'), /test aborted/);
  assert.match(state.aborted, /GET http:\/\/x\/ \(HTTP 200\) returned no Server-Timing header/);
});

test('aborts naming the missing timings', () => {
  serve(200, { 'Server-Timing': 'app;dur=1' });
  assert.throws(() => requireServerTiming('http://x/', null, { names: ['app', 'db', 'api'] }));
  assert.match(state.aborted, /without db, api\. Expected: app, db, api\./);
});

test('aborts when the header has nothing parseable', () => {
  serve(200, { 'Server-Timing': '"oops"' });
  assert.throws(() => requireServerTiming('http://x/'));
  assert.match(state.aborted, /no parseable entries/);
});

test('aborts on a network failure', () => {
  serve(0, {});
  assert.throws(() => requireServerTiming('http://x/'));
  assert.match(state.aborted, /failed before a response arrived: dial tcp/);
});

test('supports other methods and a body', () => {
  const seen = serve(201, { 'Server-Timing': 'app;dur=1' });
  requireServerTiming('http://x/orders', {}, { method: 'post', body: '{}' });
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].body, '{}');
});
