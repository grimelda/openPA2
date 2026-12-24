// Canvas graphs: parametric EQ response with draggable bands, crossover, GEQ curve and RTA.
import { parseNumber, formatDisplay, formatForDevice } from '../codec.js';
import { h, armGate, isArmed, bumpArm } from './widgets.js';
import { MODULES, GEQ_HZ } from '../catalog.js';
import { octavesOfQ } from '../afs-plan.js';
import { FULL_RANGE, passRange, viewRange } from '../peq-range.js';

/** One colour per EQ band / AFS filter, equal in lightness so none dominates on the dark panel. */
export const BAND_COLORS = ['#ff8a5b', '#ffd166', '#a8e063', '#4fd1a5', '#4fc3f7', '#8fa2ff', '#c792ff', '#f28bd2',
  '#ff6f91', '#d9a066', '#7fe0e0', '#b8c46b'];
export const bandColor = (i) => BAND_COLORS[i % BAND_COLORS.length];
const withAlpha = (hex, a) => `${hex}${Math.round(a * 255).toString(16).padStart(2, '0')}`;

// ---------- RTA overlay ----------
// Every frequency graph can show the PA2's real-time analyser behind its curve. The RTA reports 31
// third-octave bands in dB on the original app's +10 … −50 dB scale. No updates for 2.5 s, or every band
// at the floor, means no measurement mic is connected (or it hears nothing).
const RTA_TOP = 10; const RTA_FLOOR = -50;
export function rtaFeed(scope, onChange) {
  const feed = { values: null, at: 0, get live() { return this.values && Date.now() - this.at < 2500 && this.values.some((v) => v > RTA_FLOOR + 1); } };
  scope.sub(MODULES.rta.bars, (v) => {
    const vals = String(v).trim().split(/\s+/).map(Number);
    if (vals.length >= 31 && vals.every(Number.isFinite)) { feed.values = vals.slice(0, 31); feed.at = Date.now(); onChange(); }
  });
  const t = setInterval(() => { if (feed.values && Date.now() - feed.at > 2500) onChange(); }, 1500);
  scope.add(() => clearInterval(t));
  return feed;
}

/** Faint RTA bars behind a log-frequency graph, or a quiet note when there's no RTA signal. */
function drawRta(ctx, w, hh, feed, columns = null, view = FULL_RANGE) {
  if (!feed) return;
  if (!feed.live) {
    ctx.font = '500 12px "Barlow", sans-serif'; ctx.fillStyle = css('--muted'); ctx.globalAlpha = 0.7;
    ctx.textAlign = 'right'; ctx.fillText('RTA not connected', w - 10, 18); ctx.textAlign = 'start'; ctx.globalAlpha = 1;
    return;
  }
  ctx.fillStyle = css('--rta-overlay');
  feed.values.forEach((db, i) => {
    const n = Math.max(0, Math.min(1, (db - RTA_FLOOR) / (RTA_TOP - RTA_FLOOR)));
    let x0; let x1;
    if (columns) { x0 = i * (w / columns); x1 = x0 + w / columns; } else {
      x0 = xOf(GEQ_HZ[i] / 2 ** (1 / 6), w, view); x1 = xOf(GEQ_HZ[i] * 2 ** (1 / 6), w, view);
    }
    ctx.fillRect(x0 + 1, hh - n * hh, Math.max(1, x1 - x0 - 2), n * hh);
  });
  ctx.font = '600 11px "Barlow Condensed", sans-serif'; ctx.fillStyle = css('--muted');
  ctx.textAlign = 'right'; ctx.fillText('RTA', w - 10, 16); ctx.textAlign = 'start';
}

const FS = 48000;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Frequency ↔ x on a log axis. view: the {lo, hi} Hz shown, the full spectrum by default. */
export function xOf(f, w, { lo, hi } = FULL_RANGE) { return (Math.log(f / lo) / Math.log(hi / lo)) * w; }
export function fOf(x, w, { lo, hi } = FULL_RANGE) { return lo * (hi / lo) ** (x / w); }

/** Magnitude (dB) of one PEQ band at frequency f, from the RBJ audio-EQ cookbook. */
export function bandDb(b, f) {
  if (!b || !Number.isFinite(b.gain) || !Number.isFinite(b.freq) || Math.abs(b.gain) < 0.01) return 0;
  const A = 10 ** (b.gain / 40);
  const w0 = (2 * Math.PI * Math.min(b.freq, FS / 2.1)) / FS;
  const cw = Math.cos(w0); const sw = Math.sin(w0);
  let b0; let b1; let b2; let a0; let a1; let a2;
  if (b.type === 'Low Shelf' || b.type === 'High Shelf') {
    const S = Math.min(1.25, Math.max(0.1, (b.slope || 12) / 12));
    const alpha = (sw / 2) * Math.sqrt((A + 1 / A) * (1 / S - 1) + 2);
    const k = 2 * Math.sqrt(A) * alpha;
    if (b.type === 'Low Shelf') {
      b0 = A * ((A + 1) - (A - 1) * cw + k); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - k);
      a0 = (A + 1) + (A - 1) * cw + k; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - k;
    } else {
      b0 = A * ((A + 1) + (A - 1) * cw + k); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - k);
      a0 = (A + 1) - (A - 1) * cw + k; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - k;
    }
  } else {
    const alpha = sw / (2 * Math.max(0.1, b.q || 1));
    b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
  }
  const w = (2 * Math.PI * f) / FS;
  const c1 = Math.cos(w); const s1 = Math.sin(w); const c2 = Math.cos(2 * w); const s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2; const ni = -(b1 * s1 + b2 * s2);
  const dr = a0 + a1 * c1 + a2 * c2; const di = -(a1 * s1 + a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

function setupCanvas(canvas) {
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(10, r.width); const hgt = Math.max(10, r.height);
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  return { ctx, w, h: hgt };
}

// Frequency lines and labels. Zoomed in, there is room for more of them: the most useful numbers get
// their label first, and any label that would touch another is left out.
function freqGrid(ctx, w, hh, view) {
  const zoomed = view.hi / view.lo < 900;
  const taken = [];
  for (const m of zoomed ? [1, 2, 5, 3, 7, 1.5, 4, 6, 8, 9] : [1, 2, 5]) {
    for (const dec of [10, 100, 1000, 10000]) {
      const f = m * dec;
      if (f < view.lo || f > view.hi) continue;
      const x = Math.round(xOf(f, w, view)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hh); ctx.stroke();
      if (f <= 20 || f >= 20000 || x > w - 24 || (x < 22 && view.lo > 20) || taken.some((t) => Math.abs(t - x) < 28)) continue;
      taken.push(x);
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, hh - 4);
    }
  }
}

function grid(ctx, w, hh, range, yOf, view) {
  ctx.lineWidth = 1;
  ctx.strokeStyle = css('--grid');
  ctx.fillStyle = css('--muted');
  ctx.font = '500 11px "Barlow Condensed", sans-serif';
  freqGrid(ctx, w, hh, view);
  for (let d = -range; d <= range; d += range / 2) {
    const y = Math.round(yOf(d)) + 0.5;
    ctx.strokeStyle = d === 0 ? css('--grid-strong') : css('--grid');
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    if (d !== 0) ctx.fillText(`${d > 0 ? '+' : ''}${d}`, 4, y - 3);
  }
}

/**
 * Parametric EQ graph with draggable band handles (drag = freq/gain, wheel or pinch = Q).
 * bands: catalog PEQ bands. onSelect(i) when a handle is picked.
 * canvas.setPass(hp, lp) and canvas.setMargin(m) zoom the graph to the crossover range (peq-range.js).
 */
export function peqGraph(scope, bands, { range = 20, onSelect, enabledPath, rta = true } = {}) {
  const canvas = h('canvas', { class: 'graph', 'aria-label': 'Parametric EQ response. Drag the numbered points to change frequency and gain.' });
  const state = bands.map(() => ({ type: 'Bell', freq: NaN, q: 1, slope: 12, gain: 0 }));
  let enabled = true; let selected = 0; let drag = null; let raf = 0;
  let pass = { ...FULL_RANGE }; let margin = null; let view = { ...FULL_RANGE };
  const yOf = (db, hh) => hh / 2 - (db / range) * (hh / 2 - 10);
  bands.forEach((b, i) => {
    scope.sub(b.type.path, (v) => { state[i].type = v; draw(); });
    scope.sub(b.freq.path, (v) => { state[i].freq = parseNumber(v, 'hz'); draw(); });
    scope.sub(b.q.path, (v) => { state[i].q = parseFloat(v); draw(); });
    scope.sub(b.slope.path, (v) => { state[i].slope = parseFloat(v); draw(); });
    scope.sub(b.gain.path, (v) => { state[i].gain = parseNumber(v, 'db'); draw(); });
  });
  if (enabledPath) scope.sub(enabledPath, (v) => { enabled = /^on$/i.test(v); draw(); });
  const feed = rta ? rtaFeed(scope, () => draw()) : null;

  function draw() { cancelAnimationFrame(raf); raf = requestAnimationFrame(paint); }
  function paint() {
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    // Zoomed in, the margins beyond the crossover points are dimmed.
    if (margin != null) {
      const xl = Math.max(0, xOf(pass.lo, w, view)); const xr = Math.min(w, xOf(pass.hi, w, view));
      ctx.fillStyle = css('--bg'); ctx.globalAlpha = 0.5;
      ctx.fillRect(0, 0, xl, hh); ctx.fillRect(xr, 0, w - xr, hh); ctx.globalAlpha = 1;
    }
    drawRta(ctx, w, hh, feed, null, view);
    grid(ctx, w, hh, range, (d) => yOf(d, hh), view);
    // Each band in its own colour: a shaded area between 0 dB and its curve, the selected one strongest.
    const y0 = yOf(0, hh);
    state.forEach((b, i) => {
      if (!Number.isFinite(b.freq) || Math.abs(b.gain) < 0.05) return;
      const col = bandColor(i);
      ctx.beginPath(); ctx.moveTo(0, y0);
      for (let x = 0; x <= w; x += 2) ctx.lineTo(x, yOf(bandDb(b, fOf(x, w, view)), hh));
      ctx.lineTo(w, y0); ctx.closePath();
      ctx.fillStyle = withAlpha(col, i === selected ? 0.32 : 0.14); ctx.fill();
      ctx.beginPath();
      for (let x = 0; x <= w; x += 2) { const y = yOf(bandDb(b, fOf(x, w, view)), hh); x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.strokeStyle = withAlpha(col, i === selected ? 1 : 0.7); ctx.lineWidth = i === selected ? 1.75 : 1; ctx.stroke();
    });
    // sum
    ctx.beginPath();
    for (let x = 0; x <= w; x += 1.5) {
      const f = fOf(x, w, view);
      const db = state.reduce((s, b) => s + bandDb(b, f), 0);
      const y = yOf(Math.max(-range, Math.min(range, db)), hh);
      x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.strokeStyle = enabled ? css('--text') : css('--muted');
    ctx.lineWidth = 2.25; ctx.stroke();
    // handles
    ctx.font = '700 11px "Barlow Condensed", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    // The selected band is drawn last, so it stays readable where handles overlap.
    [...state.keys()].sort((a, b) => (a === selected) - (b === selected)).forEach((i) => {
      const b = state[i];
      if (!Number.isFinite(b.freq)) return;
      const { x, y, side } = handleAt(b, w, hh); const rad = i === selected ? 11 : 9;
      ctx.beginPath();
      // A band outside the zoomed range waits at the edge, pointing to where it is.
      if (side) { ctx.moveTo(x + side * (rad + 3), y); ctx.lineTo(x - side * rad, y - rad); ctx.lineTo(x - side * rad, y + rad); ctx.closePath(); } else ctx.arc(x, y, rad, 0, Math.PI * 2);
      ctx.fillStyle = bandColor(i); ctx.fill();
      if (i === selected) { ctx.lineWidth = 2.5; ctx.strokeStyle = css('--text'); ctx.stroke(); }
      ctx.fillStyle = '#161b21';
      ctx.fillText(String(i + 1), x - side * 3, y + 0.5);
    });
    ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
  }

  /** Where a band's handle sits; side is -1 or 1 when its frequency is off the left or right edge. */
  function handleAt(b, w, hh) {
    const side = b.freq < view.lo ? -1 : b.freq > view.hi ? 1 : 0;
    return { x: side < 0 ? 15 : side > 0 ? w - 15 : xOf(b.freq, w, view), y: yOf(Math.max(-range, Math.min(range, b.gain)), hh), side };
  }
  const hit = (e) => {
    const r = canvas.getBoundingClientRect(); const x = e.clientX - r.left; const y = e.clientY - r.top;
    let best = -1; let bd = 28 * 28;
    state.forEach((b, i) => {
      if (!Number.isFinite(b.freq)) return;
      const at = handleAt(b, r.width, r.height);
      const d = (at.x - x) ** 2 + (at.y - y) ** 2;
      if (d < bd || (d === bd && i === selected)) { bd = d; best = i; }
    });
    return best;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!armGate(canvas, e)) return;
    const i = hit(e);
    if (i < 0) return;
    selected = i; onSelect?.(i); draw();
    // Drag from where the handle is, not from where the finger landed on it.
    const r = canvas.getBoundingClientRect(); const at = handleAt(state[i], r.width, r.height);
    drag = { i, id: e.pointerId, dx: at.x - (e.clientX - r.left), dy: at.y - (e.clientY - r.top), side: at.side, x0: at.x }; canvas.setPointerCapture(e.pointerId); e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    bumpArm();
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left + drag.dx; const y = e.clientY - r.top + drag.dy;
    const f = Math.min(view.hi, Math.max(view.lo, fOf(x, r.width, view)));
    const g = Math.max(-range, Math.min(range, ((r.height / 2 - y) / (r.height / 2 - 10)) * range));
    const b = state[drag.i]; const band = bands[drag.i];
    // A band parked at the edge keeps its frequency until it is clearly pulled into the graph.
    if (drag.side && (drag.x0 - x) * drag.side > 12) drag.side = 0;
    const fr = drag.side ? b.freq : f < 100 ? Math.round(f * 2) / 2 : f < 1000 ? Math.round(f) : Math.round(f / 10) * 10;
    const gr = Math.round(g * 2) / 2;
    if (fr !== b.freq) { b.freq = fr; scope.client.set(band.freq.path, formatForDevice(fr, 'hz')); }
    if (gr !== b.gain) { b.gain = gr; scope.client.set(band.gain.path, formatForDevice(gr, 'db')); }
    draw();
  });
  const end = () => { drag = null; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', (e) => {
    if (!isArmed(canvas)) return;
    const i = hit(e); if (i < 0) return;
    e.preventDefault();
    const b = state[i]; const band = bands[i];
    if (b.type === 'Bell') {
      const q = Math.min(16, Math.max(0.1, +(b.q * (e.deltaY < 0 ? 1.1 : 1 / 1.1)).toFixed(1)));
      b.q = q; scope.client.set(band.q.path, formatForDevice(q, 'q'));
    }
    draw();
  }, { passive: false });
  const ro = new ResizeObserver(draw); ro.observe(canvas); scope.add(() => ro.disconnect());
  const zoom = () => { view = viewRange(pass, margin); drag = null; draw(); };
  canvas.setPass = (hpFreq, lpFreq) => { pass = passRange(hpFreq, lpFreq); zoom(); };
  canvas.setMargin = (m) => { margin = m; zoom(); };
  canvas.select = (i) => { selected = i; draw(); };
  canvas.describe = (i) => `${state[i].type} ${formatDisplay(state[i].freq, 'hz')} ${formatDisplay(state[i].gain, 'db')}`;
  return canvas;
}

/** Crossover magnitude per output band. bandsState: [{name, hpType, hpFreq, lpType, lpFreq, gain}] */
export function crossoverGraph(scope) {
  const canvas = h('canvas', { class: 'graph', 'aria-label': 'Crossover response' });
  let lastBands = [];
  const feed = scope ? rtaFeed(scope, () => canvas.update?.(lastBands)) : null;
  canvas.update = (bands) => {
    lastBands = bands;
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    drawRta(ctx, w, hh, feed);
    const top = 6; const bottom = -42;
    const yOf = (db) => ((top - db) / (top - bottom)) * hh;
    ctx.strokeStyle = css('--grid'); ctx.fillStyle = css('--muted'); ctx.font = '500 11px "Barlow Condensed", sans-serif';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) { const x = Math.round(xOf(f, w)) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hh); ctx.stroke(); ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, hh - 4); }
    for (const d of [0, -12, -24, -36]) { const y = Math.round(yOf(d)) + 0.5; ctx.strokeStyle = d === 0 ? css('--grid-strong') : css('--grid'); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.fillText(`${d}`, 4, y - 3); }
    bands.forEach((b, i) => {
      if (!b) return;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 2) {
        const f = fOf(x, w);
        const db = (Number.isFinite(b.gain) ? b.gain : 0) + filt(b.hpType, b.hpFreq, f, true) + filt(b.lpType, b.lpFreq, f, false);
        const y = yOf(Math.max(bottom - 5, Math.min(top, db)));
        x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.strokeStyle = css(`--band-${String(b.name || '').toLowerCase()}`) || css('--curve'); ctx.lineWidth = 2.25; ctx.stroke();
    });
  };
  return canvas;
}

function filt(type, fc, f, high) {
  if (!Number.isFinite(fc) || !type) return 0;
  const m = String(type).match(/(LR|BW)\s*(\d+)/);
  if (!m) return 0;
  const k = parseInt(m[2], 10) / 6; // filter order
  const r = high ? fc / f : f / fc;
  const mag = m[1] === 'LR' ? 1 / (1 + r ** k) : 1 / Math.sqrt(1 + r ** (2 * k));
  return 20 * Math.log10(Math.max(1e-6, mag));
}

/** RTA bars from a space-separated list of 31 dB values. */
export function rtaGraph() {
  const canvas = h('canvas', { class: 'graph rta', 'aria-label': 'Real-time analyser, 31 bands' });
  const peaks = new Array(31).fill(-50);
  canvas.update = (values) => {
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    const lo = RTA_FLOOR; const hi = RTA_TOP;
    const bw = w / 31;
    ctx.strokeStyle = css('--grid'); ctx.fillStyle = css('--muted'); ctx.font = '500 11px "Barlow Condensed", sans-serif';
    for (let d = -40; d <= 10; d += 10) { const y = Math.round(((hi - d) / (hi - lo)) * hh) + 0.5; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.fillText(`${d}`, 3, y - 3); }
    values.forEach((v, i) => {
      const db = Math.max(lo, Math.min(hi, v));
      const y = ((hi - db) / (hi - lo)) * hh;
      peaks[i] = Math.max(db, peaks[i] - 0.6);
      ctx.fillStyle = css('--rta');
      ctx.fillRect(i * bw + 2, y, bw - 4, hh - y);
      ctx.fillStyle = css('--accent');
      ctx.fillRect(i * bw + 2, ((hi - peaks[i]) / (hi - lo)) * hh, bw - 4, 2);
    });
  };
  return canvas;
}

/**
 * Graphic EQ drawing surface, like the original app: drag a finger or the mouse across the
 * spectrum and every band you pass is set to the height of your line. Bands between two
 * pointer samples are interpolated, so fast strokes leave no gaps.
 */
export function geqDraw(scope, bands, { range = 12, overlay = null, top = () => range } = {}) {
  const canvas = h('canvas', { class: 'graph geq-draw', 'aria-label': 'Draw the graphic EQ curve: drag across the bands to set their gain' });
  const n = bands.length;
  const gains = new Array(n).fill(NaN);
  const stroke = []; // points of the current stroke, for the trail
  let raf = 0; let last = null; let drawing = false;
  bands.forEach((b, i) => scope.sub(b.path, (v) => { gains[i] = parseNumber(v, 'db'); draw(); }));
  const feed = rtaFeed(scope, () => draw());
  // With a contour showing, the scale extends down to its −24 dB floor; the band below −range is
  // shaded as beyond what the PA2's faders can reach.
  let lo = -range;
  const yOf = (db, hh) => 8 + ((range - db) / (range - lo)) * (hh - 16);
  const dbOf = (y, hh) => Math.max(-range, Math.min(top(), Math.round((range - ((y - 8) / (hh - 16)) * (range - lo)) * 2) / 2));
  function draw() { cancelAnimationFrame(raf); raf = requestAnimationFrame(paint); }
  canvas.refresh = draw;
  function paint() {
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    const ov = overlay?.();
    lo = ov ? Math.min(-range, ov.floor ?? -range) : -range;
    drawRta(ctx, w, hh, feed, n);
    const cw = w / n;
    if (lo < -range) {
      const yr = yOf(-range, hh);
      ctx.fillStyle = css('--grid'); ctx.globalAlpha = 0.35; ctx.fillRect(0, yr, w, hh - yr); ctx.globalAlpha = 1;
      ctx.font = '500 11px "Barlow", sans-serif'; ctx.fillStyle = css('--muted');
      ctx.textAlign = 'right'; ctx.fillText(`below −${range} dB: beyond the PA2's range`, w - 10, hh - 8); ctx.textAlign = 'start';
    }
    ctx.strokeStyle = css('--grid'); ctx.lineWidth = 1;
    ctx.font = '600 10px "Barlow Condensed", sans-serif';
    for (let d = range; d >= lo; d -= 6) {
      const y = Math.round(yOf(d, hh)) + 0.5;
      ctx.strokeStyle = d === 0 ? css('--grid-strong') : css('--grid');
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      if (lo < -range) { ctx.fillStyle = css('--muted'); ctx.fillText(`${d > 0 ? '+' : ''}${d}`, 3, y - 2); }
    }
    if (top() < range) {
      // Boost limit: a red dashed line, with the band above it greyed.
      const yl = Math.round(yOf(top(), hh)) + 0.5;
      ctx.fillStyle = css('--grid'); ctx.globalAlpha = 0.3; ctx.fillRect(0, 0, w, yl); ctx.globalAlpha = 1;
      ctx.setLineDash([4, 4]); ctx.strokeStyle = css('--red'); ctx.globalAlpha = 0.8;
      ctx.beginPath(); ctx.moveTo(0, yl); ctx.lineTo(w, yl); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
      ctx.font = '500 11px "Barlow", sans-serif'; ctx.fillStyle = css('--red');
      ctx.fillText(`boost limit +${top()} dB`, 8, yl - 4);
    }
    if (ov) {
      // Layers: the quick curve (blue, dotted), the full contour on top of it (amber, dashed) and the
      // contour at the current dry/wet mix (amber, solid).
      const line = (vals, dash, alpha, width, color) => {
        ctx.beginPath();
        vals.forEach((g, i) => { const x = (i + 0.5) * cw; const y = yOf(Math.max(lo, Math.min(range, g)), hh); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
        ctx.setLineDash(dash); ctx.globalAlpha = alpha; ctx.lineWidth = width; ctx.strokeStyle = color; ctx.stroke();
        ctx.setLineDash([]); ctx.globalAlpha = 1;
      };
      const col = ov.colors || {};
      if (ov.quick) line(ov.quick, [2, 4], 0.95, 2, col.quick || css('--muted'));
      if (ov.full) line(ov.full, [5, 5], 0.55, 1.5, col.contour || css('--accent'));
      if (ov.wet) line(ov.wet, [], 0.9, 1.5, col.contour || css('--accent'));
    }
    // Hand-edited bands: ringed in the hand-edit colour.
    const marks = ov?.overrides;
    const y0 = yOf(0, hh);
    gains.forEach((g, i) => {
      if (!Number.isFinite(g)) return;
      const y = yOf(g, hh);
      ctx.fillStyle = css('--accent-dim');
      ctx.fillRect(i * cw + cw * 0.3, Math.min(y, y0), cw * 0.4, Math.max(1, Math.abs(y - y0)));
    });
    ctx.beginPath();
    gains.forEach((g, i) => { const x = (i + 0.5) * cw; const y = yOf(Number.isFinite(g) ? g : 0, hh); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = css('--curve'); ctx.lineWidth = 2.25; ctx.stroke();
    gains.forEach((g, i) => { ctx.beginPath(); ctx.arc((i + 0.5) * cw, yOf(Number.isFinite(g) ? g : 0, hh), 3, 0, Math.PI * 2); ctx.fillStyle = css('--curve'); ctx.fill(); });
    if (marks?.size) {
      ctx.strokeStyle = ov.colors?.manual || css('--text'); ctx.lineWidth = 2;
      for (const i of marks.keys()) { const g = gains[i]; ctx.beginPath(); ctx.arc((i + 0.5) * cw, yOf(Number.isFinite(g) ? g : 0, hh), 6.5, 0, Math.PI * 2); ctx.stroke(); }
    }
    if (stroke.length > 1) {
      ctx.beginPath(); stroke.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = css('--text'); ctx.globalAlpha = 0.35; ctx.lineWidth = 6; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(); ctx.globalAlpha = 1;
    }
  }
  const setBand = (i, db) => {
    if (i < 0 || i >= n || gains[i] === db) return;
    gains[i] = db;
    scope.client.set(bands[i].path, db.toFixed(1));
  };
  const apply = (e) => {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left; const y = e.clientY - r.top;
    const fi = Math.max(0, Math.min(n - 1, x / (r.width / n) - 0.5)); // fractional band index
    const db = dbOf(y, r.height);
    stroke.push([x, y]);
    if (last) {
      const [a, b] = last.fi <= fi ? [last, { fi, db }] : [{ fi, db }, last];
      for (let i = Math.ceil(a.fi); i <= Math.floor(b.fi); i++) {
        const t = b.fi === a.fi ? 1 : (i - a.fi) / (b.fi - a.fi);
        setBand(i, Math.round((a.db + (b.db - a.db) * t) * 2) / 2);
      }
    }
    setBand(Math.round(fi), db);
    last = { fi, db };
    draw();
  };
  canvas.addEventListener('pointerdown', (e) => { if (e.button !== 0 || !armGate(canvas, e)) return; drawing = true; last = null; stroke.length = 0; canvas.setPointerCapture(e.pointerId); apply(e); e.preventDefault(); });
  canvas.addEventListener('pointermove', (e) => { if (drawing) { bumpArm(); apply(e); } });
  const end = () => { drawing = false; last = null; stroke.length = 0; draw(); };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  const ro = new ResizeObserver(draw); ro.observe(canvas); scope.add(() => ro.disconnect());
  return canvas;
}

/**
 * AFS notch editor. Each notch is a handle in its slot's colour: filled for fixed notches, a ring
 * (and a dashed curve) for live ones. Drag a handle to move its frequency and depth; the selected
 * notch also gets a Q handle below it (drag sideways: right = narrower). The mouse wheel over the
 * selected notch changes Q too. With onAdd, double-tap or double-click an empty spot to add a notch
 * there; with lockDepth, dragging moves frequency only (the PA2 sets AFS depths itself).
 * opts: { state(): [{freq, gain, q}] × 12, isFixed(i), selected(), onSelect(i), onMove(i, freq, gain),
 *         onQ(i, q), onAdd?(freq, gain), lockDepth? }
 */
export const AFS_RANGE = 30; // dB shown below 0
export function afsGraph(scope, opts) {
  const canvas = h('canvas', { class: 'graph afs-graph', 'aria-label': 'Feedback suppression notches. Drag a notch sideways to move it, drag its Q handle sideways for width.' });
  let raf = 0; let drag = null; let handles = []; let lastTap = null;
  const draw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(paint); };
  const feed = rtaFeed(scope, draw);
  const used = (b) => Number.isFinite(b?.freq) && Number.isFinite(b.gain) && b.gain < -0.05;
  const TOPM = 14; const BOTM = 22;
  const yOf = (db, hh) => TOPM + (-Math.max(-AFS_RANGE, Math.min(0, db)) / AFS_RANGE) * (hh - TOPM - BOTM);
  const dbOf = (y, hh) => -((y - TOPM) / (hh - TOPM - BOTM)) * AFS_RANGE;
  const QOFF = 26; // Q handle sits this far below its notch
  const snapF = (f) => (f < 100 ? Math.round(f * 2) / 2 : f < 1000 ? Math.round(f) : f < 5000 ? Math.round(f / 2) * 2 : Math.round(f / 5) * 5);

  function paint() {
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    const st = opts.state(); const sel = opts.selected();
    drawRta(ctx, w, hh, feed);
    ctx.strokeStyle = css('--grid'); ctx.fillStyle = css('--muted'); ctx.font = '500 11px "Barlow Condensed", sans-serif';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) { const x = Math.round(xOf(f, w)) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hh); ctx.stroke(); ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, hh - 4); }
    for (let d = 0; d >= -AFS_RANGE + 1; d -= 6) { const y = Math.round(yOf(d, hh)) + 0.5; ctx.strokeStyle = d === 0 ? css('--grid-strong') : css('--grid'); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); if (d) ctx.fillText(`${d}`, 4, y - 3); }
    handles = [];
    const order = st.map((_, i) => i).filter((i) => used(st[i])).sort((a, b) => (a === sel) - (b === sel));
    if (!order.length) {
      ctx.font = '500 13px "Barlow", sans-serif'; ctx.fillStyle = css('--muted'); ctx.textAlign = 'center';
      ctx.fillText(opts.onAdd ? 'No notches. Double-tap the graph to place one.' : 'No notches yet. Ring out to let AFS find the feedback frequencies.', w / 2, hh / 2); ctx.textAlign = 'start';
    }
    // Curves first, then the summed response, then handles on top.
    for (const i of order) {
      const b = st[i]; const col = bandColor(i); const on = i === sel; const fixed = opts.isFixed(i);
      const nb = { type: 'Bell', freq: b.freq, gain: b.gain, q: b.q };
      ctx.beginPath(); ctx.moveTo(0, yOf(0, hh));
      for (let x = 0; x <= w; x += 1) ctx.lineTo(x, yOf(bandDb(nb, fOf(x, w)), hh));
      ctx.lineTo(w, yOf(0, hh)); ctx.closePath();
      ctx.fillStyle = withAlpha(col, on ? 0.28 : 0.14); ctx.fill();
      ctx.setLineDash(fixed ? [] : [4, 3]);
      ctx.strokeStyle = on ? col : withAlpha(col, 0.75); ctx.lineWidth = on ? 2 : 1.5; ctx.stroke(); ctx.setLineDash([]);
    }
    if (order.length > 1) {
      ctx.beginPath();
      for (let x = 0; x <= w; x += 1) {
        const f = fOf(x, w);
        const db = order.reduce((s, i) => s + bandDb({ type: 'Bell', freq: st[i].freq, gain: st[i].gain, q: st[i].q }, f), 0);
        const y = yOf(db, hh); x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.strokeStyle = css('--text'); ctx.globalAlpha = 0.55; ctx.lineWidth = 1.25; ctx.stroke(); ctx.globalAlpha = 1;
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const i of order) {
      const b = st[i]; const col = bandColor(i); const on = i === sel; const fixed = opts.isFixed(i);
      const x = xOf(b.freq, w); const y = yOf(b.gain, hh);
      handles.push({ i, kind: 'notch', x, y });
      const r = on ? 11 : 8.5;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      if (fixed) { ctx.fillStyle = col; ctx.fill(); } else { ctx.fillStyle = css('--panel') || '#1b2128'; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = col; ctx.stroke(); }
      if (on) { ctx.beginPath(); ctx.arc(x, y, r + 2.5, 0, Math.PI * 2); ctx.lineWidth = 2; ctx.strokeStyle = css('--text'); ctx.stroke(); }
      ctx.font = `700 ${on ? 12 : 11}px "Barlow Condensed", sans-serif`; ctx.fillStyle = fixed ? '#161b21' : col;
      ctx.fillText(String(i + 1), x, y + 0.5);
      if (b.gain < -AFS_RANGE) { ctx.fillStyle = col; ctx.font = '600 10px "Barlow Condensed", sans-serif'; ctx.fillText(`${b.gain.toFixed(0)}`, x, y - r - 7); }
      if (on) {
        // Q handle: a pill below the notch, with the bandwidth drawn as a bracket at half depth.
        const k = 2 ** (octavesOfQ(b.q || 1) / 2);
        const xl = xOf(b.freq / k, w); const xr = xOf(b.freq * k, w); const yh = yOf(b.gain / 2, hh);
        ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.beginPath();
        ctx.moveTo(xl, yh - 4); ctx.lineTo(xl, yh + 4); ctx.moveTo(xl, yh); ctx.lineTo(xr, yh); ctx.moveTo(xr, yh - 4); ctx.lineTo(xr, yh + 4); ctx.stroke();
        const qy = Math.min(hh - BOTM + 8, y + QOFF);
        const qy2 = qy === y + QOFF ? qy : y - QOFF; // flip above when there is no room below
        handles.push({ i, kind: 'q', x, y: qy2 });
        ctx.beginPath(); ctx.roundRect(x - 22, qy2 - 9, 44, 18, 9); ctx.fillStyle = col; ctx.fill();
        if (drag?.kind === 'q') { ctx.lineWidth = 2; ctx.strokeStyle = css('--text'); ctx.stroke(); }
        ctx.fillStyle = '#161b21'; ctx.font = '700 11px "Barlow Condensed", sans-serif';
        ctx.fillText(`Q ${b.q < 10 ? (b.q || 0).toFixed(1) : Math.round(b.q)}`, x, qy2 + 0.5);
        // little arrows: drag sideways
        for (const sx of [-1, 1]) { ctx.beginPath(); ctx.moveTo(x + sx * 19, qy2); ctx.lineTo(x + sx * 15, qy2 - 3.5); ctx.lineTo(x + sx * 15, qy2 + 3.5); ctx.closePath(); ctx.fill(); }
      }
    }
    ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    if (drag && st[drag.i]) {
      const b = st[drag.i];
      const txt = `${drag.i + 1} · ${formatDisplay(b.freq, 'hz')} · ${formatDisplay(b.gain, 'db')} · Q ${(b.q || 0).toFixed(1)} (1/${Math.max(1, Math.round(1 / octavesOfQ(b.q || 1)))} oct)`;
      ctx.font = '600 14px "Barlow Condensed", sans-serif'; ctx.fillStyle = css('--text'); ctx.textAlign = 'center';
      ctx.fillText(txt, w / 2, 16); ctx.textAlign = 'start';
    }
  }

  const local = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }; };
  const hit = (pt) => {
    let best = null; let bd = 24 * 24;
    for (const hd of handles) {
      const d = (hd.x - pt.x) ** 2 + (hd.y - pt.y) ** 2 - (hd.kind === 'q' ? 60 : 0);
      if (d < bd) { bd = d; best = hd; }
    }
    return best;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const pt = local(e);
    const hd = hit(pt);
    canvas.downAt = { x: pt.x, y: pt.y, onHandle: !!hd };
    if (!hd || !armGate(canvas, e)) return;
    if (hd.i !== opts.selected()) opts.onSelect(hd.i);
    const b = opts.state()[hd.i];
    drag = { i: hd.i, kind: hd.kind, x0: pt.x, q0: b.q || 10, dx: hd.x - pt.x, dy: hd.y - pt.y };
    canvas.setPointerCapture(e.pointerId); e.preventDefault(); draw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    bumpArm();
    const pt = local(e);
    if (drag.kind === 'q') {
      const q = Math.min(128, Math.max(0.5, drag.q0 * 2 ** ((pt.x - drag.x0) / 50)));
      opts.onQ(drag.i, q < 10 ? Math.round(q * 10) / 10 : Math.round(q));
    } else {
      const f = snapF(Math.min(20000, Math.max(20, fOf(pt.x + drag.dx, pt.w))));
      const g = opts.lockDepth ? opts.state()[drag.i].gain : Math.round(Math.max(-AFS_RANGE, Math.min(-0.5, dbOf(pt.y + drag.dy, pt.h))) * 2) / 2;
      opts.onMove(drag.i, f, g);
    }
    draw();
  });
  canvas.addEventListener('pointerup', (e) => {
    const was = drag; drag = null; draw();
    const d = canvas.downAt; canvas.downAt = null;
    if (was || !d || d.onHandle) return;
    const pt = local(e);
    if (Math.hypot(pt.x - d.x, pt.y - d.y) > 12) return; // a scroll or swipe, not a tap
    const now = Date.now();
    if (lastTap && now - lastTap.t < 450 && Math.hypot(pt.x - lastTap.x, pt.y - lastTap.y) < 30) {
      lastTap = null;
      if (opts.onAdd) opts.onAdd(snapF(fOf(pt.x, pt.w)), Math.round(Math.max(-AFS_RANGE, Math.min(-3, dbOf(pt.y, pt.h))) * 2) / 2);
      return;
    }
    lastTap = { t: now, x: pt.x, y: pt.y };
    // A single tap near a notch's frequency selects it.
    const st = opts.state(); let bi = -1; let bx = 30;
    st.forEach((b, i) => { if (used(b)) { const dx = Math.abs(xOf(b.freq, pt.w) - pt.x); if (dx < bx) { bx = dx; bi = i; } } });
    if (bi >= 0 && bi !== opts.selected()) opts.onSelect(bi);
  });
  canvas.addEventListener('pointercancel', () => { drag = null; canvas.downAt = null; draw(); });
  canvas.addEventListener('wheel', (e) => {
    if (!isArmed(canvas)) return;
    const i = opts.selected(); const b = opts.state()[i];
    if (!used(b)) return;
    e.preventDefault();
    const q = Math.min(128, Math.max(0.5, (b.q || 10) * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    opts.onQ(i, q < 10 ? Math.round(q * 10) / 10 : Math.round(q));
    draw();
  }, { passive: false });
  const ro = new ResizeObserver(draw); ro.observe(canvas); scope.add(() => ro.disconnect());
  canvas.redraw = draw;
  canvas.rtaPeak = () => {
    if (!feed.live) return null;
    let bi = 0; feed.values.forEach((v, i) => { if (v > feed.values[bi]) bi = i; });
    return GEQ_HZ[bi];
  };
  return canvas;
}

/**
 * Interactive crossover graph. Each band has three handles in its colour: high-pass and low-pass
 * (drag sideways to move the frequency) and gain (drag up/down). A filter set to Out sits hollow at
 * the edge and can be dragged in. Tap anywhere to select the loudest band at that frequency.
 * opts: { bands: [{name}], selected(): i, onSelect(i), onFreq(i, 'hp'|'lp', hz), onGain(i, db) }
 */
export function xoverGraph(scope, opts) {
  const canvas = h('canvas', { class: 'graph xo-graph', 'aria-label': 'Crossover response. Drag a band’s handles to change its filters and gain; tap to select a band.' });
  const st = opts.bands.map((b) => ({ name: b.name }));
  let raf = 0; let drag = null; let handles = [];
  const draw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(paint); };
  const feed = rtaFeed(scope, draw);
  const TOP = 12; const BOTTOM = -42;
  const yOf = (db, hh) => ((TOP - db) / (TOP - BOTTOM)) * hh;
  const dbOf = (y, hh) => TOP - (y / hh) * (TOP - BOTTOM);
  const resp = (b, f) => (Number.isFinite(b.gain) ? b.gain : 0) + filt(b.hpType, b.hpFreq, f, true) + filt(b.lpType, b.lpFreq, f, false);
  const colorOf = (name) => css(`--band-${name.toLowerCase()}`);

  function paint() {
    if (!canvas.isConnected) return;
    const { ctx, w, h: hh } = setupCanvas(canvas);
    drawRta(ctx, w, hh, feed);
    ctx.strokeStyle = css('--grid'); ctx.fillStyle = css('--muted'); ctx.font = '500 11px "Barlow Condensed", sans-serif';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) { const x = Math.round(xOf(f, w)) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hh); ctx.stroke(); ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, hh - 4); }
    for (const d of [12, 0, -12, -24, -36]) { const y = Math.round(yOf(d, hh)) + 0.5; ctx.strokeStyle = d === 0 ? css('--grid-strong') : css('--grid'); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.fillText(`${d > 0 ? '+' : ''}${d}`, 4, y - 3); }
    const sel = opts.selected();
    handles = [];
    st.forEach((b, i) => {
      const col = colorOf(b.name); const on = i === sel;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 2) { const y = yOf(Math.max(BOTTOM - 6, Math.min(TOP, resp(b, fOf(x, w)))), hh); x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      if (on) { ctx.lineTo(w, hh); ctx.lineTo(0, hh); ctx.closePath(); ctx.fillStyle = withAlpha(col, 0.12); ctx.fill(); }
      ctx.strokeStyle = on ? col : withAlpha(col, 0.55); ctx.lineWidth = on ? 2.5 : 1.75; ctx.stroke();
      const g = Number.isFinite(b.gain) ? b.gain : 0;
      const hpX = Number.isFinite(b.hpFreq) ? xOf(b.hpFreq, w) : 6;
      const lpX = Number.isFinite(b.lpFreq) ? xOf(b.lpFreq, w) : w - 6;
      const atX = (x) => yOf(Math.max(BOTTOM, Math.min(TOP, resp(b, fOf(x, w)))), hh);
      handles.push({ i, kind: 'hp', x: hpX, y: Number.isFinite(b.hpFreq) ? atX(hpX) : yOf(g, hh), out: !Number.isFinite(b.hpFreq) });
      handles.push({ i, kind: 'lp', x: lpX, y: Number.isFinite(b.lpFreq) ? atX(lpX) : yOf(g, hh), out: !Number.isFinite(b.lpFreq) });
      handles.push({ i, kind: 'gain', x: (hpX + lpX) / 2, y: yOf(Math.max(BOTTOM, Math.min(TOP, g)), hh) });
    });
    // Draw unselected bands' handles small, the selected band's large with labels.
    for (const hd of [...handles].sort((a, b) => (a.i === sel) - (b.i === sel))) {
      const col = colorOf(st[hd.i].name); const on = hd.i === sel;
      ctx.beginPath();
      if (hd.kind === 'gain') ctx.roundRect(hd.x - (on ? 14 : 9), hd.y - (on ? 6 : 4), on ? 28 : 18, on ? 12 : 8, 4);
      else ctx.arc(hd.x, hd.y, on ? 9 : 5.5, 0, Math.PI * 2);
      if (hd.out) { ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke(); } else { ctx.fillStyle = on ? col : withAlpha(col, 0.8); ctx.fill(); }
      if (on && drag && drag.i === hd.i && drag.kind === hd.kind) { ctx.lineWidth = 2.5; ctx.strokeStyle = css('--text'); ctx.stroke(); }
      if (on && hd.kind !== 'gain') {
        ctx.font = '700 10px "Barlow Condensed", sans-serif'; ctx.fillStyle = '#161b21'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        if (!hd.out) ctx.fillText(hd.kind === 'hp' ? 'HP' : 'LP', hd.x, hd.y + 0.5);
        ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
      }
    }
    // Readout while dragging
    if (drag) {
      const b = st[drag.i];
      const txt = drag.kind === 'gain' ? `${b.name} gain ${formatDisplay(b.gain, 'db')}` : `${b.name} ${drag.kind === 'hp' ? 'high-pass' : 'low-pass'} ${formatDisplay(drag.kind === 'hp' ? b.hpFreq : b.lpFreq, 'hz')}`;
      ctx.font = '600 14px "Barlow Condensed", sans-serif'; ctx.fillStyle = css('--text'); ctx.textAlign = 'center';
      ctx.fillText(txt, w / 2, 18); ctx.textAlign = 'start';
    }
  }

  const local = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }; };
  const hit = (pt) => {
    const sel = opts.selected();
    let best = null; let bd = 26 * 26;
    for (const hd of handles) {
      const d = (hd.x - pt.x) ** 2 + (hd.y - pt.y) ** 2 - (hd.i === sel ? 120 : 0); // prefer the selected band
      if (d < bd) { bd = d; best = hd; }
    }
    return best;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !armGate(canvas, e)) return;
    const pt = local(e);
    const hd = hit(pt);
    if (!hd) {
      // Select the band that is loudest where you tapped.
      const f = fOf(pt.x, pt.w);
      let bi = 0; let bv = -Infinity;
      st.forEach((b, i) => { const v = resp(b, f); if (v > bv) { bv = v; bi = i; } });
      opts.onSelect(bi); draw(); return;
    }
    if (hd.i !== opts.selected()) opts.onSelect(hd.i);
    // Drag from where the handle was grabbed. A gain below the graph starts from its real level, not the edge.
    const y0 = hd.kind === 'gain' && Number.isFinite(st[hd.i].gain) ? yOf(Math.max(-60, st[hd.i].gain), pt.h) : hd.y;
    drag = { ...hd, dx: hd.x - pt.x, dy: y0 - pt.y }; canvas.setPointerCapture(e.pointerId); e.preventDefault(); draw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    bumpArm();
    const pt = local(e);
    if (drag.kind === 'gain') {
      const db = Math.round(Math.max(-60, Math.min(20, dbOf(pt.y + drag.dy, pt.h))) * 2) / 2;
      opts.onGain(drag.i, db);
    } else {
      const f = Math.min(20000, Math.max(16, fOf(pt.x + drag.dx, pt.w)));
      const fr = f < 100 ? Math.round(f) : f < 1000 ? Math.round(f / 5) * 5 : Math.round(f / 50) * 50;
      opts.onFreq(drag.i, drag.kind, fr);
    }
    draw();
  });
  const end = () => { drag = null; draw(); };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  const ro = new ResizeObserver(draw); ro.observe(canvas); scope.add(() => ro.disconnect());
  canvas.setBand = (i, k, v) => { st[i][k] = v; draw(); };
  canvas.redraw = draw;
  return canvas;
}
