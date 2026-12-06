// Lets node:test import k6/index.js, which imports k6 built-in modules that
// only exist inside the k6 binary. Each "k6..." specifier is mapped to a small
// in-memory stand-in under tests/helpers/k6-stubs/.
import { register } from 'node:module';

register('./k6-hooks.ts', import.meta.url);
