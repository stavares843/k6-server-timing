const STUBS = {
  k6: 'k6.js',
  'k6/http': 'http.js',
  'k6/metrics': 'metrics.js',
  'k6/execution': 'execution.js',
};

export async function resolve(specifier, context, nextResolve) {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
    return {
      url: new URL('./k6-stubs/' + STUBS[specifier], import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
