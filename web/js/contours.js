// Loudness / weighting contours for the graphic EQ, evaluated at the PA2's 31 GEQ centre frequencies.
// Each curve is first normalised to 0 dB at 1 kHz (as apu.software/contour does). Applied as-is it is a
// weighting (the ear's sensitivity: lows and highs pulled down); inverted it becomes loudness
// compensation (lows and highs lifted). The shape is then stretched to fill the GEQ's range exactly
// (lowest band at −12 dB, highest at the boost limit), so nothing is ever clipped, and an offset can
// squash it upwards (towards boosts only) or downwards (towards cuts only), again without clipping.
import { GEQ_HZ } from './catalog.js';

export const GEQ_FLOOR = -12; // the PA2's GEQ faders run −12 … +12 dB
export const GEQ_CEIL = 12;
export const SAFE_BOOST = 6; // boosts above this need the GEQ boost limit unlocked

const log10 = Math.log10;

// ---- A, C and ITU-R 468 (closed-form, IEC 61672 / ITU-R BS.468-4) ----
function aWeight(f) {
  const f2 = f * f;
  const ra = (12194 ** 2 * f2 * f2) / ((f2 + 20.6 ** 2) * Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) * (f2 + 12194 ** 2));
  return 20 * log10(ra);
}
function cWeight(f) {
  const f2 = f * f;
  return 20 * log10((12194 ** 2 * f2) / ((f2 + 20.6 ** 2) * (f2 + 12194 ** 2)));
}
function itu468(f) {
  const h1 = -4.737338981378384e-24 * f ** 6 + 2.043828333606125e-15 * f ** 4 - 1.363894795463638e-7 * f ** 2 + 1;
  const h2 = 1.306612257412824e-19 * f ** 5 - 2.118150887518656e-11 * f ** 3 + 5.559488023498642e-4 * f;
  return 20 * log10((1.246332637532143e-4 * f) / Math.hypot(h1, h2));
}

// ---- K-weighting (ITU-R BS.1770 pre-filter + RLB high-pass, 48 kHz coefficients) ----
function biquadDb([b0, b1, b2], [a1, a2], f, fs = 48000) {
  const w = (2 * Math.PI * f) / fs;
  const re = (c0, c1, c2) => c0 + c1 * Math.cos(w) + c2 * Math.cos(2 * w);
  const im = (c1, c2) => -(c1 * Math.sin(w) + c2 * Math.sin(2 * w));
  const num = Math.hypot(re(b0, b1, b2), im(b1, b2));
  const den = Math.hypot(re(1, a1, a2), im(a1, a2));
  return 20 * log10(num / den);
}
function kWeight(f) {
  return biquadDb([1.53512485958697, -2.69169618940638, 1.19839281085285], [-1.69065929318241, 0.73248077421585], f)
    + biquadDb([1, -2, 1], [-1.99004745483398, 0.99007225036621], f);
}

// ---- ISO 226:2003 equal-loudness contours ----
const ISO_F = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500];
const ISO_AF = [0.532, 0.506, 0.480, 0.455, 0.432, 0.409, 0.387, 0.367, 0.349, 0.330, 0.315, 0.301, 0.288, 0.276, 0.267, 0.259, 0.253, 0.250, 0.246, 0.244, 0.243, 0.243, 0.243, 0.242, 0.242, 0.245, 0.254, 0.271, 0.301];
const ISO_LU = [-31.6, -27.2, -23.0, -19.1, -15.9, -13.0, -10.3, -8.1, -6.2, -4.5, -3.1, -2.0, -1.1, -0.4, 0.0, 0.3, 0.5, 0.0, -2.7, -4.1, -1.0, 1.7, 2.5, 1.2, -2.1, -7.1, -11.2, -10.7, -3.1];
const ISO_TF = [78.5, 68.7, 59.5, 51.1, 44.0, 37.5, 31.5, 26.5, 22.1, 17.9, 14.4, 11.4, 8.6, 6.2, 4.4, 3.0, 2.2, 2.4, 3.5, 1.7, -1.3, -4.2, -6.0, -5.4, -1.5, 6.0, 12.6, 13.9, 12.3];
/** SPL (dB) needed at each ISO frequency to sound as loud as `phon` dB at 1 kHz. */
function isoSpl(phon) {
  return ISO_F.map((_, i) => {
    const af = ISO_AF[i]; const lu = ISO_LU[i]; const tf = ISO_TF[i];
    const Af = 4.47e-3 * (10 ** (0.025 * phon) - 1.15) + (0.4 * 10 ** ((tf + lu) / 10 - 9)) ** af;
    return (10 / af) * log10(Af) - lu + 94;
  });
}
/**
 * Sensitivity (the weighting form) at f: minus the equal-loudness SPL. ISO 226 stops at 12.5 kHz, so above
 * it the 12.5 kHz value is held and the A-weighting roll-off is added (an approximation, flagged in the UI).
 */
function isoWeight(phon) {
  const spl = isoSpl(phon);
  const lf = ISO_F.map(log10);
  return (f) => {
    const x = log10(f);
    let i = lf.findIndex((v) => v >= x);
    if (i === 0) return -spl[0];
    if (i < 0) return -spl[spl.length - 1] + aWeight(f) - aWeight(12500);
    const t = (x - lf[i - 1]) / (lf[i] - lf[i - 1]);
    return -(spl[i - 1] + (spl[i] - spl[i - 1]) * t);
  };
}

export const CONTOURS = [
  { id: 'none', label: 'Off' },
  { id: 'iso40', label: 'ISO 226 · 40 phon', fn: isoWeight(40), note: 'Equal loudness, quiet listening' },
  { id: 'iso60', label: 'ISO 226 · 60 phon', fn: isoWeight(60), note: 'Equal loudness, conversation level' },
  { id: 'iso80', label: 'ISO 226 · 80 phon', fn: isoWeight(80), note: 'Equal loudness, loud listening' },
  { id: 'a', label: 'A-weighting', fn: aWeight, note: 'IEC 61672, low-level hearing' },
  { id: 'c', label: 'C-weighting', fn: cWeight, note: 'IEC 61672, high-level hearing' },
  { id: 'k', label: 'K-weighting', fn: kWeight, note: 'ITU-R BS.1770, the LUFS meter curve' },
  { id: 'itu468', label: 'ITU-R 468', fn: itu468, note: 'Noise weighting, 6 kHz presence peak' },
];

// A contour is held as 31 positions u in 0 … 1 (0 = its lowest band, 1 = its highest). On the GEQ:
//   gain = mix × (lo + (hi − lo) × u)
// With the offset centred, lo = −12 dB and hi = the boost limit (+6, or +12 unlocked). An upward offset
// raises lo, reaching 0 dB at 100% (boosts only); a downward one lowers hi, reaching 0 dB at 100% (cuts
// only). Every band moves in proportion, so the curve gets flatter but keeps its shape, and no band is
// pinned or sticks out. Hand-edited bands are stored the same way, so the sliders scale them too; an edit
// outside lo … hi gives a u outside 0 … 1, and the caller limits the resulting gain to the GEQ's range.
/** The contour's lowest and highest gain in dB at 100% wet. */
export function contourRange({ top = SAFE_BOOST, offset = 0 } = {}) {
  const o = Math.max(-1, Math.min(1, offset));
  return { lo: GEQ_FLOOR * (1 - Math.max(0, o)), hi: top * (1 + Math.min(0, o)) };
}

/** The contour's 31 positions (0 … 1), or null for 'none'. Normalised to 0 dB at 1 kHz first, then inverted if asked. */
export function contourUnits(id, invert = false) {
  const c = CONTOURS.find((x) => x.id === id);
  if (!c?.fn) return null;
  const ref = c.fn(1000);
  const raw = GEQ_HZ.map((f) => (invert ? -1 : 1) * (c.fn(f) - ref));
  const lo = Math.min(...raw); const span = Math.max(...raw) - lo || 1;
  return raw.map((v) => (v - lo) / span);
}

/** Position → gain in dB. */
export function unitToDb(u, { top = SAFE_BOOST, offset = 0, mix = 1 } = {}) {
  const { lo, hi } = contourRange({ top, offset });
  return mix * (lo + (hi - lo) * u);
}

/** Gain in dB → position, the inverse of unitToDb. At 0% wet the gain is read as 100% wet. */
export function dbToUnit(db, { top = SAFE_BOOST, offset = 0, mix = 1 } = {}) {
  const g = mix > 0.01 ? db / mix : db;
  const { lo, hi } = contourRange({ top, offset });
  return (g - lo) / (hi - lo);
}

/** The contour's 31 gains in dB at 100% wet (unrounded), or null for 'none'. */
export function contourGains(id, invert = false, { top = SAFE_BOOST, offset = 0 } = {}) {
  return contourUnits(id, invert)?.map((u) => unitToDb(u, { top, offset })) ?? null;
}

// ---- GEQ quick curves ----
// The PA2's Quick Curves as described in its manual (the exact factory shapes aren't published):
//   My Band: low-end boost with a low-mid cut, high end slightly down.
//   Speech: low end rolled off, mud cut, presence lift for intelligibility.
//   Performance Venue: like My Band without the low-mid cut, with more cut at the very top.
//   DJ: lows and highs up, mids down (the "smiley face").
// Each is a sum of smooth bumps on a log-frequency (octave) scale: [centre Hz, gain dB, width in octaves].
const bumps = (list) => (f) => list.reduce((acc, [fc, g, w]) => acc + g * Math.exp(-0.5 * (Math.log2(f / fc) / w) ** 2), 0);
export const QUICK_CURVES = [
  { id: 'Flat', label: 'Flat' },
  { id: 'MyBand', label: 'My band', fn: (f) => bumps([[80, 3, 0.9], [315, -3, 0.7], [16000, -2, 0.8]])(f) },
  { id: 'Speech', label: 'Speech', fn: (f) => bumps([[20, -9, 1.0], [63, -3, 0.7], [250, -2, 0.6], [3150, 3, 0.8], [16000, -1.5, 0.6]])(f) },
  { id: 'PerformanceVenue', label: 'Venue', fn: (f) => bumps([[80, 3, 0.9], [12500, -2, 0.6], [20000, -4, 0.6]])(f) },
  { id: 'DJ', label: 'DJ', fn: (f) => bumps([[50, 5, 1.1], [800, -2.5, 1.2], [12500, 4, 1.1]])(f) },
];
/** The quick curve's 31 gains in dB, rounded to the GEQ's 0.5 dB steps; Flat is all zeros. */
export function quickGains(id) {
  const q = QUICK_CURVES.find((x) => x.id === id);
  return GEQ_HZ.map((f) => (q?.fn ? Math.round(q.fn(f) * 2) / 2 : 0));
}
