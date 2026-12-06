// Shared state for the k6 stand-ins. Tests reset and inspect it.
export const state = (globalThis.__k6stub = globalThis.__k6stub || {
  initContext: true,
  metrics: new Map(),
  http: null,
  exec: null,
  aborted: null,
});

export function resetState() {
  state.initContext = true;
  state.metrics = new Map();
  state.http = null;
  state.aborted = null;
  state.exec = {
    vu: { idInTest: 1, iterationInScenario: 0, metrics: { tags: {} } },
    scenario: { name: 'default', startTime: Date.now(), iterationInTest: 0 },
    test: { options: { scenarios: {} } },
  };
}

resetState();
