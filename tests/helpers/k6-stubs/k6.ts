export function group<T>(name: string, fn: () => T): T {
  return fn();
}

export function check() {
  return true;
}

export function fail(message: string): never {
  throw new Error(message);
}
