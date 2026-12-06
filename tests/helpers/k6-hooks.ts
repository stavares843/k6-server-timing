const STUBS: Record<string, string> = {
  k6: 'k6.ts',
  'k6/http': 'http.ts',
  'k6/metrics': 'metrics.ts',
  'k6/execution': 'execution.ts',
};

type Resolved = { url: string; format?: string | null; shortCircuit?: boolean };
type NextResolve = (specifier: string, context: object) => Promise<Resolved>;

export async function resolve(specifier: string, context: object, nextResolve: NextResolve): Promise<Resolved> {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
    // Through nextResolve, so tsx marks the stub as TypeScript for its load hook.
    return nextResolve(new URL('./k6-stubs/' + STUBS[specifier], import.meta.url).href, context);
  }
  return nextResolve(specifier, context);
}
