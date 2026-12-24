// Graphic EQ contours: fill the range, never clip, and squash in proportion with the offset.
import assert from 'node:assert/strict';
import { CONTOURS, GEQ_FLOOR, contourGains, contourUnits, unitToDb, dbToUnit } from '../web/js/contours.js';

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} ≈ ${b}`);
for (const { id } of CONTOURS.filter((c) => c.fn)) for (const inv of [false, true]) for (const top of [6, 12]) {
  const at = (offset) => contourGains(id, inv, { top, offset });
  const ends = (g) => [Math.min(...g), Math.max(...g)];
  near(ends(at(0))[0], GEQ_FLOOR); near(ends(at(0))[1], top);
  near(ends(at(1))[0], 0); near(ends(at(1))[1], top); // fully up: boosts only
  near(ends(at(-1))[0], GEQ_FLOOR); near(ends(at(-1))[1], 0); // fully down: cuts only
  // Every offset keeps the shape: each band stays at the same fraction of the curve's height
  const u = contourUnits(id, inv);
  for (const o of [-1, -0.76, -0.3, 0.3, 0.76, 1]) {
    const g = at(o); const [lo, hi] = ends(g);
    assert.ok(lo >= GEQ_FLOOR - 1e-9 && hi <= top + 1e-9);
    g.forEach((v, i) => near((v - lo) / (hi - lo), u[i], `${id} ${o}`));
  }
}
// A hand edit reads back as the same gain, also outside the squashed range
for (const db of [-12, -6, 0, 3, 6]) for (const offset of [-1, 0, 0.76, 1]) {
  const o = { top: 6, offset, mix: 0.64 };
  near(unitToDb(dbToUnit(db, o), o), db);
}
console.log('contours: all checks passed');
