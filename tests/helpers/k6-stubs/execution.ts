import { state } from './state.js';

export default {
  get vu() {
    return state.exec.vu;
  },
  get scenario() {
    if (!state.exec.scenario) throw new Error('scenario information is not available outside a scenario');
    return state.exec.scenario;
  },
  get test() {
    return Object.assign({}, state.exec.test, {
      abort(message?: unknown) {
        state.aborted = message === undefined ? '' : String(message);
        throw new Error('test aborted: ' + state.aborted);
      },
    });
  },
};
