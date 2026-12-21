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
