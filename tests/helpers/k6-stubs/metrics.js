import { state } from './state.js';

class Metric {
  constructor(type, name, isTime) {
    if (!state.initContext) throw new Error('metrics must be declared in the init context');
    const existing = state.metrics.get(name);
    if (existing) {
      if (existing.type !== type) throw new Error(`metric ${name} already registered as ${existing.type}`);
      return existing;
    }
    this.type = type;
    this.name = name;
    this.isTime = Boolean(isTime);
    this.samples = [];
    state.metrics.set(name, this);
  }

  add(value, tags) {
    this.samples.push({ value: Number(value), tags: Object.assign({}, tags || {}) });
    return true;
  }
}

export class Trend extends Metric {
  constructor(name, isTime) {
    super('trend', name, isTime);
  }
}

export class Rate extends Metric {
  constructor(name) {
    super('rate', name);
  }
}

export class Counter extends Metric {
  constructor(name) {
    super('counter', name);
  }
}

export class Gauge extends Metric {
  constructor(name) {
    super('gauge', name);
  }
}
