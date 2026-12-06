import { state } from './state.js';

function request(method, url, body, params) {
  if (!state.http) throw new Error('no http handler set in test');
  return state.http({ method, url, body, params });
}

export default {
  request,
  get: (url, params) => request('GET', url, null, params),
};
