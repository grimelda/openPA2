// Preset file parse/build round trip on a synthetic file with the layout of a PA2 1.2.0.1 preset.
import assert from 'node:assert/strict';
import { parsePreset, buildPreset, presetNotches, withNotches, AFS_OBJ } from '../web/js/preset-file.js';

const text = new TextEncoder().encode('PRESET,Default,CLASS,DriveRackAFS,Afs,');
const recs = [];
const rec = (sv, obj, type, val) => {
  const size = type === 6 || type === 4 ? 4 : 1; const b = new Uint8Array(8 + size); const v = new DataView(b.buffer);
  v.setUint16(0, sv); v.setUint8(2, 1); v.setUint32(3, obj); v.setUint8(7, type);
  if (type === 6) v.setFloat32(8, val); else if (size === 4) v.setInt32(8, val); else v.setUint8(8, val);
  recs.push(b);
};
rec(0, 3, 1, 1); rec(6, AFS_OBJ, 1, 11); rec(12, AFS_OBJ, 1, 1); rec(20, AFS_OBJ, 6, 49.5); rec(21, AFS_OBJ, 6, -6); rec(22, AFS_OBJ, 6, 6.8); rec(23, AFS_OBJ, 1, 1); rec(0, 601, 6, -2);
const name = new TextEncoder().encode('AFS test');
const head = new Uint8Array(36); new DataView(head.buffer).setUint32(32, text.length);
const tail = new Uint8Array(4 + name.length + 6); const tv = new DataView(tail.buffer);
tv.setUint32(0, name.length); tail.set(name, 4); tv.setUint16(4 + name.length, 75); tv.setUint32(6 + name.length, recs.length);
const file = Uint8Array.from([...head, ...text, ...tail, ...recs.flatMap((r) => [...r])]);

const p = parsePreset(file);
assert.equal(p.name, 'AFS test'); assert.equal(p.slot, 75); assert.equal(p.recs.length, 8);
assert.deepEqual([...buildPreset(p)], [...file], 'byte-identical round trip');
assert.equal(presetNotches(p).length, 1);
const twelve = Array.from({ length: 12 }, (_, i) => ({ n: i + 1, freq: 100 * (i + 1), gain: -3 - i, q: 10 }));
const p2 = parsePreset(buildPreset(withNotches(p, twelve, { fixed: 12 })));
const got = presetNotches(p2);
assert.equal(got.length, 12); assert.equal(got[11].freq, 1200); assert.equal(got[11].gain, -14); assert.equal(got[0].status, 1);
assert.equal(p2.recs.find((r) => r.obj === AFS_OBJ && r.sv === 6).value, 12);
assert.equal(p2.recs.find((r) => r.obj === AFS_OBJ && r.sv === 12).value, 12);
assert.equal(p2.recs.at(-1).obj, 601, 'other objects stay after AFS');
console.log('preset file ok');
