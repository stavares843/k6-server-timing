export function group(name, fn) {
  return fn();
}

export function check() {
  return true;
}

export function fail(message) {
  throw new Error(message);
}
