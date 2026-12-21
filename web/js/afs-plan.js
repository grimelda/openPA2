// AFS notch helpers.
//
// The PA2 has 12 AFS notch filters (Band_1..12). Whether one is fixed or live is not a property of the
// filter but of its slot: the highest-numbered MaxFixedFilters slots are fixed, the rest are live.
// Unused filters read "-" for frequency, depth and Q.

export const AFS_SLOTS = 12;
export const isUsed = (s) => !!s && Number.isFinite(s.gain) && s.gain < -0.05 && Number.isFinite(s.freq);
export const fixedStart = (fixedCount) => AFS_SLOTS - fixedCount;
export const isFixedSlot = (i, fixedCount) => i >= fixedStart(fixedCount);

/** Bandwidth in octaves of a peaking/notch filter with this Q (RBJ cookbook definition). */
export const octavesOfQ = (q) => (2 / Math.LN2) * Math.asinh(1 / (2 * q));

/**
 * Which newly used slot is the notch AFS placed for a test tone at targetHz: the one closest to it
 * in octaves, among slots that were free (or held another frequency) when the capture started.
 * before: Map slot → frequency at the start. Returns -1 when nothing new is in use yet.
 */
export function pickCaught(states, before, targetHz) {
  let best = -1; let bestD = Infinity;
  states.forEach((s, i) => {
    if (!isUsed(s)) return;
    const was = before.get(i);
    if (was !== undefined && Math.abs(Math.log2(was / s.freq)) < 0.01) return;
    const d = Math.abs(Math.log2(s.freq / targetHz));
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

/**
 * Fixed-filter count that keeps the given slots fixed: the fixed region is the top of the slot
 * range, so it must reach down to the lowest of them. Never less than prevFixed.
 */
export const fixedCountToKeep = (slots, prevFixed) =>
  Math.max(prevFixed, slots.length ? AFS_SLOTS - Math.min(...slots) : 0);
