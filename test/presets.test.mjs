// Preset reordering: the copy plan, and a real reorder against the simulator over TCP.
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { PA2Client } from '../web/js/client.js';
import { MODULES, DEVICE } from '../web/js/catalog.js';
import { planReorder, pickScratch, runReorder } from '../web/js/preset-order.js';

// Apply a plan to a fake store and check every slot ends up with the right preset.
function simulate(order, scratch) {
  const names = order.map((_, i) => `P${i + 1}`);
  const slots = names.slice();
  for (const st of planReorder(order, names, scratch)) { assert.equal(slots[st.from - 1], st.name); slots[st.to - 1] = st.name; }
  order.forEach((src, i) => { if (i + 1 !== scratch) assert.equal(slots[i], `P${src}`); });
}
simulate([2, 1, 3, 4, 5], 5); // swap
simulate([3, 1, 2, 4, 5], 5); // move 3 to the top
simulate([2, 3, 1, 5, 4, 6], 6); // two cycles
assert.equal(planReorder([1, 2, 3], ['a', 'b', 'c'], 3).length, 0);
assert.equal(planReorder([2, 1, 3], ['a', 'b', 'c'], 3).length, 3);
assert.throws(() => planReorder([2, 1, 3], ['a', 'b', 'c'], 1));
assert.equal(pickScratch([2, 1, 3, 4], ['a', 'b', '', 'Live']), 3);
assert.equal(pickScratch([2, 1, 3, 4], ['a', 'b', 'x', 'Live']), 4);
console.log('reorder plan ok');

class TcpTransport extends EventTarget {
  open(host, port) {
    this.s = net.connect({ host, port });
    let rest = '';
    this.s.on('connect', () => this.dispatchEvent(new CustomEvent('open')));
    this.s.on('data', (d) => { const p = (rest + d).split(/\r?\n/); rest = p.pop(); for (const l of p) if (l) this.dispatchEvent(new CustomEvent('line', { detail: l })); });
    this.s.on('close', () => this.dispatchEvent(new CustomEvent('closed', { detail: 'closed' })));
    this.s.on('error', () => {});
  }
  send(l) { this.s?.write(l + '\n'); }
  close() { this.s?.destroy(); }
}

const PORT = 19373;
const sim = spawn(process.execPath, ['sim/pa2-sim.mjs', '--port', String(PORT)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 600));
const c = new PA2Client(new TcpTransport());
const wait = (fn, ms = 4000) => new Promise((res, rej) => { const t0 = Date.now(); const i = setInterval(() => { if (fn()) { clearInterval(i); res(); } else if (Date.now() - t0 > ms) { clearInterval(i); rej(new Error('timeout')); } }, 20); });
try {
  c.connect('127.0.0.1', 'administrator', PORT);
  await wait(() => c.state === 'ready');
  const p = MODULES.presets;
  const thr = MODULES.comp.threshold.path;
  c.subscribe(DEVICE.currentPreset);
  for (let i = 1; i <= 8; i++) c.get(p.name(i));
  await wait(() => c.values.has(p.name(8)));
  const names = Array.from({ length: p.count }, (_, i) => c.values.get(p.name(i + 1)) || '');
  // Move preset 3 to slot 1 (1 and 2 shift down), and preset 1 (factory slot) must be writable.
  const order = Array.from({ length: p.count }, (_, i) => i + 1);
  order.splice(0, 0, order.splice(2, 1)[0]);
  const scratch = pickScratch(order, names);
  const steps = planReorder(order, names, scratch);
  const res = await runReorder(c, steps, { settleMs: 50 });
  assert.equal(res.ok, true, res.error);
  for (let i = 1; i <= 3; i++) c.get(p.name(i));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([1, 2, 3].map((i) => c.values.get(p.name(i))), [names[2], names[0], names[1]]);
  // The settings moved with the names: slot 1 now holds old preset 3 (threshold -13 dB in the sim).
  c.subscribe(thr);
  c.trigger(p.recall, '1');
  await wait(() => c.values.get(thr) === '-13.0dB');
  c.trigger(p.recall, '2');
  await wait(() => c.values.get(thr) === '-11.0dB');
  console.log(`reorder on sim ok (${steps.length} steps, scratch slot ${scratch})`);
  console.log('ALL PRESET TESTS PASSED');
} finally { c.disconnect(); sim.kill(); }
process.exit(0);
