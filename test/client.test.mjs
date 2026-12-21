// End-to-end: PA2Client over real TCP to the simulator, including a forced drop + reconnect.
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { PA2Client } from '../web/js/client.js';
import { MODULES, DEVICE } from '../web/js/catalog.js';
import { tokenize, parseLine, parseNumber } from '../web/js/codec.js';
import { planAdd, planSetFixed, planRemove, isFixedSlot } from '../web/js/afs-plan.js';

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

// codec unit checks
assert.deepEqual(tokenize('subr "\\\\Preset\\StereoGEQ\\SV\\31.5 Hz" "-3.0dB"'), ['subr', '\\\\Preset\\StereoGEQ\\SV\\31.5 Hz', '-3.0dB']);
assert.equal(parseNumber('1.25kHz', 'hz'), 1250);
assert.equal(parseNumber('0.0050 s', 'ms'), 5);
assert.equal(parseNumber('Inf:1', 'ratio'), Infinity);
assert.equal(parseLine('connect logged in as administrator').ok, true);

// AFS slot planning: the highest-numbered MaxFixedFilters slots are fixed.
{
  const empty = () => Array.from({ length: 12 }, () => ({ freq: 1000, gain: 0, q: 1 }));
  const n = (freq, gain = -6, q = 20) => ({ freq, gain, q });
  let s = empty();
  // fixed notch with free fixed slots: highest free fixed slot, no change to the fixed count
  let r = planAdd(s, 2, { ...n(2500), fixed: true });
  assert.equal(r.slot, 11); assert.equal(r.fixedCount, 2);
  s[11] = n(2500); s[10] = n(630);
  // fixed region full: grows by one into slot 9
  r = planAdd(s, 2, { ...n(4000), fixed: true });
  assert.equal(r.slot, 9); assert.equal(r.fixedCount, 3);
  // ...moving the live notch that was there to the lowest free live slot
  s[9] = n(160);
  r = planAdd(s, 2, { ...n(4000), fixed: true });
  assert.deepEqual(r.writes.map((w) => w.slot), [0, 9]); assert.equal(r.writes[0].freq, 160); assert.equal(r.dropped, null);
  // live notch: lowest free live slot
  r = planAdd(s, 2, { ...n(800), fixed: false });
  assert.equal(r.slot, 0); assert.equal(r.fixedCount, 2);
  // all 12 fixed and used
  r = planAdd(Array.from({ length: 12 }, () => n(500)), 12, { ...n(800), fixed: true });
  assert.equal(r.ok, false);
  // no live slot left
  r = planAdd(Array.from({ length: 12 }, () => n(500)), 4, { ...n(800), fixed: false });
  assert.equal(r.ok, false);
  // live → fixed right below the border only moves the border
  r = planSetFixed(s, 2, 9, true);
  assert.equal(r.fixedCount, 3); assert.equal(r.writes.length, 0); assert.equal(r.slot, 9);
  // fixed → live at the border only moves it
  r = planSetFixed(s, 2, 10, false);
  assert.equal(r.fixedCount, 1); assert.equal(r.writes.length, 0);
  // live → fixed elsewhere: cleared first, then placed in a fixed slot
  s = empty(); s[3] = n(3150); s[11] = n(2500);
  r = planSetFixed(s, 2, 3, true);
  assert.deepEqual(r.writes.map((w) => [w.slot, w.gain]), [[3, 0], [10, -6]]); assert.equal(r.slot, 10);
  // fixed → live when it isn't at the border
  r = planSetFixed(s, 3, 11, false);
  assert.equal(r.slot, 0); assert.equal(r.fixedCount, 3); assert.ok(!isFixedSlot(r.slot, r.fixedCount));
  assert.deepEqual(planRemove(5).writes, [{ slot: 5, gain: 0 }]);
  console.log('afs planning ok');
}

const PORT = 19372;
const sim = spawn(process.execPath, ['sim/pa2-sim.mjs', '--port', String(PORT), '--drop-every', '3'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 600));
const c = new PA2Client(new TcpTransport());
const states = [];
c.addEventListener('state', (e) => states.push(e.detail));
const wait = (fn, ms = 4000) => new Promise((res, rej) => { const t0 = Date.now(); const i = setInterval(() => { if (fn()) { clearInterval(i); res(); } else if (Date.now() - t0 > ms) { clearInterval(i); rej(new Error('timeout')); } }, 20); });
try {
  c.connect('127.0.0.1', 'administrator', PORT);
  await wait(() => c.state === 'ready');
  const thr = MODULES.comp.threshold.path;
  c.subscribe(thr);
  await wait(() => c.values.has(thr));
  // burst of writes coalesces to the last value
  for (let v = -1; v >= -30; v--) c.set(thr, `${v}.0`);
  await new Promise((r) => setTimeout(r, 800));
  await wait(() => c.values.get(thr) === '-30.0dB');
  console.log('coalesced write ok:', c.values.get(thr));
  // simulator drops us after 3 s; we must come back and resubscribe
  await wait(() => states.includes('reconnecting'), 5000);
  await wait(() => c.state === 'ready', 6000);
  c.set(thr, '-12.0');
  await wait(() => c.values.get(thr) === '-12.0dB', 3000);
  console.log('reconnect + resubscribe ok; states:', states.join(' > '));
  // a write made while disconnected is replayed after reconnecting
  await wait(() => c.state === 'reconnecting', 5000);
  c.set(thr, '-7.0');
  await wait(() => c.state === 'ready', 6000);
  await new Promise((r) => setTimeout(r, 900));
  await wait(() => c.values.get(thr) === '-7.0dB', 3000);
  console.log('offline write replayed ok');
  // disconnect says goodbye: every subscription is dropped before the socket closes
  const sent = [];
  const t = c.t; const tSend = t.send.bind(t); const tClose = t.close.bind(t);
  t.send = (l) => { sent.push(l); tSend(l); };
  t.close = () => { sent.push('CLOSE'); tClose(); };
  const t0 = Date.now();
  c.disconnect();
  await wait(() => sent.includes('CLOSE'));
  assert.ok(Date.now() - t0 < 1000, 'closed once the queue drained, not by the fallback timer');
  assert.ok(sent.includes(`unsub "${thr}"`) && sent.indexOf(`unsub "${thr}"`) < sent.indexOf('CLOSE'));
  assert.equal(c.subs.size, 0);
  console.log('disconnect unsubscribes first ok:', sent.length - 1, 'lines then close');
  t.send = tSend; t.close = tClose;
  // wrong password is reported, no retry loop
  const c2 = new PA2Client(new TcpTransport());
  let fail = false; c2.addEventListener('authfail', () => { fail = true; });
  c2.connect('127.0.0.1', 'nope', PORT);
  await wait(() => fail);
  assert.equal(c2.state, 'failed');
  console.log('bad password rejected ok');
  c2.disconnect();
  console.log('ALL TESTS PASSED');
} finally { c.disconnect(); sim.kill(); }
process.exit(0);
