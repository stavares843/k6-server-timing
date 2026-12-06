import { requireServerTiming } from '../../../k6/index.js';

export const options = { vus: 1, iterations: 1 };

export function setup() {
  requireServerTiming(__ENV.BASE_URL + __ENV.CHECK_PATH, {}, { names: ['app', 'db'] });
}

export default function () {}
