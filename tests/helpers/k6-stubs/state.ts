// Shared state for the k6 stand-ins. Tests reset and inspect it.
export interface StubState {
  initContext: boolean;
  metrics: Map<string, any>;
  http: ((req: { method: string; url: string; body: unknown; params?: object }) => unknown) | null;
  exec: any;
  aborted: string | null;
}

const g = globalThis as typeof globalThis & { __k6stub?: StubState };
export const state: StubState = (g.__k6stub = g.__k6stub || {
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
