// Slot planning for hand-placed AFS notches.
//
// The PA2 has 12 AFS notch filters (Band_1..12). Whether one is fixed or live is not a property of the
// filter but of its slot: the highest-numbered MaxFixedFilters slots are fixed, the rest are live. So
// adding a fixed notch, or turning a live one into a fixed one, means picking the right slot and
// sometimes widening the fixed region. These functions work out the writes; they don't send anything.
//
// slots: 12 entries of { freq, gain, q } (0-based; slot 0 = Band_1). fixedCount: MaxFixedFilters.
// A write is { slot, freq, gain, q } (all set) or { slot, gain: 0 } (clear).

export const AFS_SLOTS = 12;
export const isUsed = (s) => !!s && Number.isFinite(s.gain) && s.gain < -0.05 && Number.isFinite(s.freq);
export const fixedStart = (fixedCount) => AFS_SLOTS - fixedCount;
export const isFixedSlot = (i, fixedCount) => i >= fixedStart(fixedCount);

const put = (slot, s) => ({ slot, freq: s.freq, gain: s.gain, q: s.q });

/**
 * Place a new notch. Fixed notches take the highest free fixed slot; if all fixed slots are in use the
 * fixed region grows by one (moving a live notch out of the way, or dropping it when no live slot is
 * free: AFS finds live feedback again by itself). Live notches take the lowest free live slot.
 * Returns { ok, slot, fixedCount, writes, dropped, reason }.
 */
export function planAdd(slots, fixedCount, notch) {
  const start = fixedStart(fixedCount);
  if (notch.fixed) {
    for (let i = AFS_SLOTS - 1; i >= start; i--) {
      if (!isUsed(slots[i])) return { ok: true, slot: i, fixedCount, writes: [put(i, notch)] };
    }
    if (fixedCount >= AFS_SLOTS) return { ok: false, reason: 'All 12 filters are fixed and in use. Remove one first.' };
    const slot = start - 1;
    const writes = [];
    let dropped = null;
    if (isUsed(slots[slot])) {
      const free = firstFreeLive(slots, slot);
      if (free >= 0) writes.push(put(free, slots[slot]));
      else dropped = slot;
    }
    writes.push(put(slot, notch));
    return { ok: true, slot, fixedCount: fixedCount + 1, writes, dropped };
  }
  const free = firstFreeLive(slots, start);
  if (free < 0) return { ok: false, reason: fixedCount >= AFS_SLOTS ? 'All 12 filters are fixed. Lower the number of fixed filters to make room for live ones.' : 'All live filters are in use. Clear live filters or remove one first.' };
  return { ok: true, slot: free, fixedCount, writes: [put(free, notch)] };
}

function firstFreeLive(slots, end) {
  for (let i = 0; i < end; i++) if (!isUsed(slots[i])) return i;
  return -1;
}

/** Remove a notch: its depth goes to 0 dB, which the PA2 shows as an unused filter. */
export function planRemove(slot) {
  return { ok: true, writes: [{ slot, gain: 0 }] };
}

/**
 * Switch a notch between fixed and live. A notch right at the border only moves the border (no
 * filter moves); otherwise it is moved to a slot on the other side, keeping frequency, depth and Q.
 * Returns { ok, slot (its new slot), fixedCount, writes, dropped, reason }.
 */
export function planSetFixed(slots, fixedCount, slot, fixed) {
  const s = slots[slot];
  if (!isUsed(s)) return { ok: false, reason: 'That filter is not in use.' };
  if (isFixedSlot(slot, fixedCount) === fixed) return { ok: true, slot, fixedCount, writes: [] };
  const start = fixedStart(fixedCount);
  if (fixed && slot === start - 1) return { ok: true, slot, fixedCount: fixedCount + 1, writes: [] };
  if (!fixed && slot === start) return { ok: true, slot, fixedCount: fixedCount - 1, writes: [] };
  const rest = slots.map((x, i) => (i === slot ? { ...x, gain: 0 } : x));
  const r = planAdd(rest, fixedCount, { ...s, fixed });
  if (!r.ok) return r;
  // Clear the old slot first: the plan may reuse it for a live notch it had to move.
  return { ...r, writes: [{ slot, gain: 0 }, ...r.writes] };
}

/** Bandwidth in octaves of a peaking/notch filter with this Q (RBJ cookbook definition). */
export const octavesOfQ = (q) => (2 / Math.LN2) * Math.asinh(1 / (2 * q));
