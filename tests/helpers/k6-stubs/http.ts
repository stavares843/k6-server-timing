import { state } from './state.js';

function request(method: string, url: string, body: unknown, params?: object) {
  if (!state.http) throw new Error('no http handler set in test');
  return state.http({ method, url, body, params });
}

export default {
  request,
  get: (url: string, params?: object) => request('GET', url, null, params),
};
