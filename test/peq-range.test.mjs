// Output PEQ graph range: crossover range plus a margin on the log axis.
import assert from 'node:assert/strict';
import { FULL_RANGE, passRange, viewRange } from '../web/js/peq-range.js';

const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-9, `${a} ≈ ${b}`);

// Full range ignores the crossover
assert.deepEqual(viewRange(passRange(120, 1800), null), FULL_RANGE);
// 100 Hz – 1.6 kHz is 4 octaves: 25% is one octave each side, 50% is two
let v = viewRange(passRange(100, 1600), 0.25); near(v.lo, 50); near(v.hi, 3200);
v = viewRange(passRange(100, 1600), 0.5); near(v.lo, 25); near(v.hi, 6400);
// A filter that is Out leaves its side open to the end of the spectrum
v = viewRange(passRange(NaN, 160), 0.25); assert.equal(v.lo, 20); assert.ok(v.hi > 160 && v.hi < 320);
v = viewRange(passRange(2000, NaN), 0.25); assert.equal(v.hi, 20000); assert.ok(v.lo > 1000 && v.lo < 2000);
assert.deepEqual(viewRange(passRange(NaN, NaN), 0.25), FULL_RANGE);
// Crossed or equal filters have no pass range: show everything
assert.deepEqual(viewRange(passRange(2000, 500), 0.25), FULL_RANGE);
assert.deepEqual(viewRange(passRange(500, 500), 0.25), FULL_RANGE);
// A very narrow band still shows an octave
v = viewRange(passRange(1000, 1100), 0.25); near(v.hi / v.lo, 2);
console.log('PEQ graph range ok');
