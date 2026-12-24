// End-to-end: PA2Client over real TCP to the simulator, including a forced drop + reconnect.
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { PA2Client } from '../web/js/client.js';
import { MODULES, DEVICE } from '../web/js/catalog.js';
import { tokenize, parseLine, parseNumber } from '../web/js/codec.js';
import { isFixedSlot, isUsed, octavesOfQ, pickCaught, fixedCountToKeep } from '../web/js/afs-plan.js';
import { simAfsWizardNext, isAfsWizardState } from '../web/js/afs-wizard.js';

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
// ls rows as the real unit sends them (tab, name, " : ", value; names can contain spaces)
assert.deepEqual(parseLine('\tNumBands : 2'), { kind: 'item', key: 'NumBands', value: '2' });
assert.deepEqual(parseLine('\tBack Line Delay : '), { kind: 'item', key: 'Back Line Delay', value: '' });

// AFS slots: the highest-numbered MaxFixedFilters slots are fixed; "-" reads as unused.
assert.equal(isFixedSlot(11, 1), true); assert.equal(isFixedSlot(10, 1), false); assert.equal(isFixedSlot(0, 12), true);
assert.equal(isUsed({ freq: parseNumber('-', 'hz'), gain: parseNumber('-', 'db'), q: NaN }), false);
assert.equal(isUsed({ freq: 630, gain: -6, q: 40 }), true);
assert.ok(Math.abs(octavesOfQ(1.41) - 1) < 0.01);
assert.equal(simAfsWizardNext('PromptDefaultFilters', { event: 'Next', choice: 'No' }), 'SetFilters');
assert.equal(simAfsWizardNext('PromptDefaultFilters', { event: 'Next', choice: 'Yes' }), 'SetType');
assert.equal(simAfsWizardNext('GainUp', { event: 'Tick', filtersFull: true }), 'GainStop');
assert.equal(simAfsWizardNext('GainUp', { event: 'Exit' }), 'Inactive');
assert.ok(isAfsWizardState('GainUp') && !isAfsWizardState('StartAutoEQ'));
{
  const free = { freq: NaN, gain: NaN, q: NaN };
  const st = Array.from({ length: 12 }, () => ({ ...free }));
  st[0] = { freq: 44, gain: -6, q: 10 };
  const before = new Map([[0, 44]]);
  assert.equal(pickCaught(st, before, 250), -1, 'nothing new yet');
  st[1] = { freq: 3150, gain: -6, q: 12 }; st[2] = { freq: 247, gain: -6, q: 12 };
  assert.equal(pickCaught(st, before, 250), 2, 'closest new notch to the target');
  st[0] = { freq: 252, gain: -9, q: 12 };
  assert.equal(pickCaught(st, before, 250), 0, 'a slot that moved to a new frequency counts');
  assert.equal(fixedCountToKeep([2], 0), 10);
  assert.equal(fixedCountToKeep([11], 4), 4);
  assert.equal(fixedCountToKeep([], 3), 3);
}
console.log('afs helpers ok');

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
