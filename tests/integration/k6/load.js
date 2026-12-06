// k6 script used by tests/integration/k6.test.ts. Imports the module from disk
// the same way a user would after copying it next to their script.
import http from 'k6/http';
import { group, sleep } from 'k6';
import {
  createServerTimingMetrics,
  requireServerTiming,
  serverTimingTextSummary,
  tagPhase,
  trackServerTiming,
  withServerTimingSummary,
} from '../../../k6/index.js';

const BASE = __ENV.BASE_URL;

createServerTimingMetrics(['app', 'db', 'ext-api']);

export const options = withServerTimingSummary(
  {
    scenarios: {
      load: {
        executor: 'ramping-vus',
        startVUs: 0,
        stages: [
          { duration: '1s', target: 3 },
          { duration: '2s', target: 3 },
          { duration: '1s', target: 0 },
        ],
        gracefulRampDown: '5s',
      },
    },
  },
  { names: ['app', 'db', 'ext-api'], routes: ['GET /users/:id', 'POST /orders'], groups: ['::checkout'] }
);

export function setup() {
  requireServerTiming(BASE + '/health', {}, { names: ['app', 'db'] });
}

export default function () {
  tagPhase({ warmup: 1 });

  const users = { tags: { name: 'GET /users/:id' } };
  trackServerTiming(http.get(BASE + '/users/' + (__ITER % 10), users), users);

  group('checkout', function () {
    const orders = { tags: { name: 'POST /orders' } };
    trackServerTiming(http.post(BASE + '/orders', '{}', orders), orders);
  });

  for (const mode of ['sum', 'max', 'each']) {
    const search = { tags: { name: 'GET /search ' + mode } };
    trackServerTiming(http.get(BASE + '/search?mode=' + mode, search), { tags: search.tags, repeated: mode });
  }

  const plain = { tags: { name: 'GET /plain' } };
  trackServerTiming(http.get(BASE + '/plain', plain), plain);

  sleep(0.02);
}

export function handleSummary(data) {
  const out = {};
  out[__ENV.SUMMARY_JSON] = JSON.stringify(data);
  out[__ENV.SUMMARY_TXT] = serverTimingTextSummary(data);
  return out;
}
