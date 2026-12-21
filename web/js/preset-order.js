// Reordering presets on the unit.
// The PA2 has no "move preset" command, so a new order is written by copying presets through the
// running settings: recall slot A, then store into slot B. A cycle of moves (1→2→3→1) needs one spare
// slot to hold the first preset while the others shift, so a reorder overwrites one scratch slot.
import { MODULES, DEVICE } from './catalog.js';

/**
 * Plan the copies that turn the current layout into `order`.
 * order[s - 1] is the old slot whose preset should end up in slot s. names[s - 1] is slot s's name now.
 * Returns [{ from, to, name }]; each step is "recall `from`, store it in `to` as `name`".
 */
export function planReorder(order, names, scratch) {
  const n = order.length;
  if ([...order].sort((a, b) => a - b).some((v, i) => v !== i + 1)) throw new Error('order is not a permutation');
  if (order[scratch - 1] !== scratch) throw new Error(`scratch slot ${scratch} is part of the new order`);
  const steps = [];
  const seen = new Array(n + 1).fill(false);
  for (let s0 = 1; s0 <= n; s0++) {
    if (seen[s0] || order[s0 - 1] === s0) continue;
    // Park slot s0's preset, pull each source into its target round the cycle, then unpark.
    steps.push({ from: s0, to: scratch, name: names[s0 - 1] });
    seen[s0] = true;
    let cur = s0;
    let src = order[cur - 1];
    while (src !== s0) {
      steps.push({ from: src, to: cur, name: names[src - 1] });
      seen[src] = true;
      cur = src;
      src = order[cur - 1];
    }
    steps.push({ from: scratch, to: cur, name: names[s0 - 1] });
  }
  return steps;
}

/** The slot to use as scratch: the highest unmoved slot, preferring one whose name looks unused. */
export function pickScratch(order, names) {
  const free = order.map((v, i) => i + 1).filter((s) => order[s - 1] === s);
  const unused = free.filter((s) => /^\s*$|^\(empty\)$|^preset\s*\d+$|^user\s*\d+$|^empty/i.test(names[s - 1] || ''));
  return (unused.length ? unused : free).at(-1) ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run planned steps against the unit. Each recall is confirmed by reading CurrentPreset back, and each
 * store by reading the slot's name back, before the next step. Stops at the first step the unit
 * doesn't confirm. onStep(i, step) reports progress; isCancelled() is checked between steps.
 */
export async function runReorder(client, steps, { onStep = () => {}, isCancelled = () => false, settleMs = 700, timeoutMs = 5000 } = {}) {
  const p = MODULES.presets;
  const readBack = async (path, ok) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      client.get(path);
      await sleep(250);
      if (ok(client.values.get(path))) return true;
    }
    return false;
  };
  for (let i = 0; i < steps.length; i++) {
    if (isCancelled()) return { ok: false, done: i, error: 'Stopped.' };
    const st = steps[i];
    onStep(i, st);
    if (client.state !== 'ready') return { ok: false, done: i, error: 'Lost the connection to the PA2.' };
    client.trigger(p.recall, String(st.from));
    if (!(await readBack(DEVICE.currentPreset, (v) => parseInt(v, 10) === st.from))) return { ok: false, done: i, error: `The PA2 didn’t confirm recalling preset ${st.from}.` };
    await sleep(settleMs);
    client.trigger(p.name(st.to), st.name);
    client.trigger(p.store, String(st.to));
    await sleep(settleMs);
    if (!(await readBack(p.name(st.to), (v) => v === st.name))) return { ok: false, done: i, error: `The PA2 didn’t confirm storing slot ${st.to}.` };
  }
  return { ok: true, done: steps.length };
}
