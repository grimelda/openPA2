// Which part of the spectrum an output PEQ graph shows: everything, or the band's crossover range
// plus a margin. The margin is a share of that range as it looks on the graph (log frequency), so it
// is equally wide on both sides.
export const FULL_RANGE = { lo: 20, hi: 20000 };
export const PEQ_RANGES = [
  { id: 'full', label: 'Full', title: 'Show 20 Hz to 20 kHz', margin: null },
  { id: '25', label: '±25%', title: 'Show this band’s crossover range plus a quarter of its width on each side', margin: 0.25 },
  { id: '50', label: '±50%', title: 'Show this band’s crossover range plus half its width on each side', margin: 0.5 },
];

const clamp = (f) => Math.min(FULL_RANGE.hi, Math.max(FULL_RANGE.lo, f));

/** The part of the spectrum the crossover sends to a band. A filter that is Out or unknown (NaN) leaves that side open. */
export function passRange(hpFreq, lpFreq) {
  const lo = Number.isFinite(hpFreq) ? clamp(hpFreq) : FULL_RANGE.lo;
  const hi = Number.isFinite(lpFreq) ? clamp(lpFreq) : FULL_RANGE.hi;
  return hi > lo ? { lo, hi } : { ...FULL_RANGE };
}

/** The frequencies to show for a pass range and margin (null = everything); never less than an octave. */
export function viewRange(pass, margin) {
  if (margin == null) return { ...FULL_RANGE };
  const oct = Math.log2(pass.hi / pass.lo);
  const pad = 2 ** Math.max(oct * margin, (1 - oct) / 2);
  return { lo: clamp(pass.lo / pad), hi: clamp(pass.hi * pad) };
}
