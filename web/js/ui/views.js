// Editor views, one per processing block.
import { MODULES, BANDS, GEQ_BANDS, DEVICE, isPresetModified } from '../catalog.js';
import { parseNumber, formatForDevice, formatDisplay } from '../codec.js';
import { h, fader, toggle, choice, actionButton, meterBar, toast, Scope } from './widgets.js';
import { peqGraph, xoverGraph, rtaGraph, geqDraw, afsGraph, bandColor } from './graphs.js';
import { PEQ_RANGES } from '../peq-range.js';
import { xoverSafety } from '../safety.js';
import { isUsed, isFixedSlot, octavesOfQ, pickCaught, fixedCountToKeep } from '../afs-plan.js';
import { startTone, setTone, stopTone, toneRunning } from '../test-tone.js';
import { WIZARD, AFS_WIZARD_STATES, isAfsWizardState } from '../afs-wizard.js';
import { planReorder, pickScratch, runReorder } from '../preset-order.js';
import { CONTOURS, GEQ_FLOOR, GEQ_CEIL, SAFE_BOOST, contourGains, contourRange, unitToDb, dbToUnit, QUICK_CURVES, quickGains } from '../contours.js';

const panel = (title, toggles, ...body) => h('section', { class: 'editor' },
  h('header', { class: 'ed-head' }, h('h2', {}, title), h('div', { class: 'ed-tools' }, toggles)),
  ...body);

// ---------- Graphic EQ ----------
// GEQ curve layers, per GEQ (stereo / left / right), kept across view switches for this session:
//   1. Quick curve (blue): the PA2's quick curves, as a base.
//   2. Contour (amber): a loudness contour on top, at the dry/wet and offset sliders. If quick curve +
//      contour would pass −12 dB or the boost limit, the contour is shrunk just enough to fit (never clipped).
//   3. Hand edits (pink): a band you change by hand keeps your edit until you revert it, or pick another
//      quick curve or contour. With a contour on, edits are stored on the contour's scale, so the sliders
//      scale them too.
// The app writes the bands itself and sets the PA2's own Quick Curve to Manual, so the two never fight.
const contourState = new Map();
export const LAYER_COLORS = { quick: '#4fc3f7', contour: '#ffb547', manual: '#f28bd2' };

// Boost limit shared by all GEQs: bands stay at or below +6 dB unless it is unlocked. Unlocking asks
// first and locks again after 3 minutes without GEQ changes. Never persisted, so a reload locks it.
const BOOST_RELOCK_MS = 3 * 60 * 1000;
const boost = Object.assign(new EventTarget(), { unlocked: false, timer: 0 });
const boostTop = () => (boost.unlocked ? GEQ_CEIL : SAFE_BOOST);
function setBoost(on) {
  clearTimeout(boost.timer);
  boost.unlocked = on;
  if (on) boost.timer = setTimeout(() => { setBoost(false); toast(`GEQ boost limit back on: +${SAFE_BOOST} dB.`); }, BOOST_RELOCK_MS);
  boost.dispatchEvent(new Event('change'));
}
const bumpBoost = () => {
  if (!boost.unlocked) return;
  clearTimeout(boost.timer);
  boost.timer = setTimeout(() => { setBoost(false); toast(`GEQ boost limit back on: +${SAFE_BOOST} dB.`); }, BOOST_RELOCK_MS);
};
function askBoost() {
  if (boost.unlocked) return true;
  if (!confirm(`Allow graphic EQ boosts above +${SAFE_BOOST} dB, up to +${GEQ_CEIL} dB?\n\nLarge boosts can push amplifiers and drivers into clipping. Increases are ramped in 1 dB steps. The limit comes back on after 3 minutes without changes.`)) return false;
  setBoost(true);
  return true;
}
// Pull every band above the limit back down to it (a decrease, so it is always safe to apply at once).
function enforceBoost(scope, bands) {
  if (boost.unlocked) return;
  for (const b of bands) {
    const v = parseNumber(scope.client.values.get(b.path), 'db');
    if (Number.isFinite(v) && v > SAFE_BOOST) scope.client.set(b.path, SAFE_BOOST.toFixed(1));
  }
}

function boostButton(scope) {
  const btn = h('button', { type: 'button', class: 'toggle boost-lock' }, h('span', { class: 'led' }), h('span', { class: 'tg-label' }));
  const sync = () => {
    btn.classList.toggle('on', !boost.unlocked); btn.classList.toggle('unlocked', boost.unlocked);
    btn.setAttribute('aria-pressed', String(!boost.unlocked));
    btn.lastChild.textContent = boost.unlocked ? `Boost up to +${GEQ_CEIL} dB` : `Boost limit +${SAFE_BOOST} dB`;
    btn.title = boost.unlocked ? 'Tap to limit boosts to +6 dB again' : 'Tap to allow boosts up to +12 dB';
  };
  btn.addEventListener('click', () => { if (boost.unlocked) setBoost(false); else askBoost(); });
  scope.on(boost, 'change', sync);
  sync();
  return btn;
}

function geqLayers(scope, g, onChange) {
  const key = g.enable.path;
  if (!contourState.has(key)) contourState.set(key, { quick: null, id: 'none', invert: false, mix: 100, offset: 0, overrides: new Map() });
  const st = contourState.get(key);
  const cOn = () => st.id !== 'none';
  const on = () => st.quick != null || cOn();
  const opts = (mix = st.mix / 100) => ({ top: boostTop(), offset: st.offset / 100, mix });
  const round = (v) => Math.round(v * 2) / 2;
  const quick = () => quickGains(st.quick);
  // Contour layer in dB at the current sliders, without hand edits.
  const contourLayer = () => contourGains(st.id, st.invert, opts())?.map((v) => v * st.mix / 100) ?? null;
  // How far the contour layer can go on top of the quick curve without leaving −12 … top.
  const fit = (q, c) => c.reduce((s, v, i) => {
    if (v > 0 && q[i] + v > boostTop()) return Math.min(s, Math.max(0, (boostTop() - q[i]) / v));
    if (v < 0 && q[i] + v < GEQ_FLOOR) return Math.min(s, Math.max(0, (GEQ_FLOOR - q[i]) / v));
    return s;
  }, 1);
  const targets = () => {
    if (!on()) return null;
    const q = quick(); const c = contourLayer();
    const limit = (v) => Math.max(GEQ_FLOOR, Math.min(boostTop(), v));
    if (c) {
      // Hand edits are positions on the contour's scale. Each is limited on its own, so an edit never shrinks the contour.
      const k = fit(q, c);
      return q.map((v, i) => limit(round(v + k * (st.overrides.has(i) ? unitToDb(st.overrides.get(i), opts()) : c[i]))));
    }
    // Quick curve only: hand edits are plain dB values.
    return q.map((v, i) => limit(st.overrides.has(i) ? st.overrides.get(i) : v));
  };
  let applying = false; let raf = 0; let rampT = 0;
  // Send the targets. Increases of more than 1 dB are ramped in 1 dB steps every 80 ms.
  const apply = () => {
    clearTimeout(rampT);
    const t = targets(); if (!t) return;
    let more = false;
    applying = true;
    t.forEach((target, i) => {
      const p = g.bands[i];
      const now = parseNumber(scope.client.values.get(p.path), 'db');
      let next = target;
      if (Number.isFinite(now) && target - now > 1) { next = now + 1; more = true; }
      if (now !== next) scope.client.set(p.path, next.toFixed(1));
    });
    applying = false;
    if (more) rampT = setTimeout(apply, 80);
    refresh();
  };
  const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(apply); onChange(); };
  // A band you change by hand while a layer is on becomes a hand edit.
  g.bands.forEach((b, i) => scope.sub(b.path, (v, local) => {
    if (applying || !local || !on()) return;
    const db = parseNumber(v, 'db'); if (!Number.isFinite(db)) return;
    if (cOn()) {
      const q = quick(); const k = fit(q, contourLayer());
      st.overrides.set(i, dbToUnit((db - q[i]) / (k > 0.01 ? k : 1), opts()));
    } else st.overrides.set(i, db);
    refresh();
  }));
  scope.on(boost, 'change', () => { if (on()) schedule(); });

  const pickNew = (fn) => { fn(); st.overrides.clear(); if (on()) schedule(); else refresh(); };
  // 1. Quick curve
  const qSel = h('select', { 'aria-label': 'Quick curve' },
    h('option', { value: '' }, 'None'), ...QUICK_CURVES.map((q) => h('option', { value: q.id }, q.label)));
  qSel.value = st.quick ?? '';
  qSel.addEventListener('change', () => pickNew(() => {
    st.quick = qSel.value || null;
    // Keep the PA2's own quick curve out of the way: the app sets the bands.
    if (st.quick) scope.client.set(g.curve.path, 'Manual');
  }));
  // 2. Contour
  const sel = h('select', { 'aria-label': 'Loudness contour' },
    ...CONTOURS.map((c) => h('option', { value: c.id, selected: c.id === st.id }, c.label)));
  sel.addEventListener('change', () => pickNew(() => { st.id = sel.value; }));
  const invBtn = h('button', { type: 'button', class: 'toggle' }, h('span', { class: 'led' }), h('span', { class: 'tg-label' }, 'Invert'));
  invBtn.addEventListener('click', () => { if (!cOn()) return; st.invert = !st.invert; schedule(); });
  const mix = fader(scope, { path: `local:geq-mix:${key}`, label: 'Dry / wet', unit: '%', min: 0, max: 100, step: 1 }, {
    compact: true, format: (v) => `${Math.round(v)}% wet`,
    sender: (v) => { st.mix = v; mix.setValue(v); if (cOn()) schedule(); },
  });
  mix.setValue(st.mix);
  const off = fader(scope, { path: `local:geq-offset:${key}`, label: 'Offset', unit: '%', min: -100, max: 100, step: 1, center: 0 }, {
    compact: true, format: (v) => (Math.round(v) === 0 ? 'centre' : `${Math.abs(Math.round(v))}% ${v > 0 ? 'up' : 'down'}`),
    sender: (v) => { st.offset = v; off.setValue(v); if (cOn()) schedule(); },
  });
  off.setValue(st.offset);
  const note = h('span', { class: 'hint contour-note' });
  // 3. Hand edits: one chip per band (tap to revert it), plus Revert all.
  const chips = h('div', { class: 'override-chips' });
  const revertAll = h('button', { class: 'btn ghost small', type: 'button', onclick: () => { st.overrides.clear(); schedule(); } }, 'Revert all');
  const overrideRow = h('div', { class: 'row wrap override-row layer', style: { '--layer': LAYER_COLORS.manual } }, h('span', { class: 'layer-name' }, 'Hand edits'), chips, revertAll);
  function refresh() {
    const c = CONTOURS.find((x) => x.id === st.id);
    invBtn.disabled = !cOn(); mix.classList.toggle('disabled', !cOn()); off.classList.toggle('disabled', !cOn());
    invBtn.setAttribute('aria-pressed', String(st.invert)); invBtn.classList.toggle('on', st.invert);
    const { lo, hi } = contourRange(opts());
    const signed = (v) => `${v > 0.05 ? '+' : ''}${+v.toFixed(1) || 0}`;
    note.textContent = cOn()
      ? `${c.note}${st.invert ? ', inverted (loudness compensation)' : ''}. Runs from ${signed(lo)} to ${signed(hi)} dB at 100% wet${/^iso/.test(st.id) ? '; above 12.5 kHz estimated' : ''}.`
      : '';
    const t = targets();
    const list = [...st.overrides.keys()].sort((x, y) => x - y);
    chips.replaceChildren(...list.map((i) => {
      const db = t ? t[i] : 0;
      return h('button', { type: 'button', class: 'chip', title: `Undo the hand edit at ${GEQ_BANDS[i]}`, onclick: () => { st.overrides.delete(i); schedule(); } },
        `${GEQ_BANDS[i]} ${db > 0 ? '+' : ''}${db.toFixed(1)} ×`);
    }));
    overrideRow.hidden = !list.length;
    onChange();
  }
  scope.add(() => { cancelAnimationFrame(raf); clearTimeout(rampT); });
  const overlay = () => {
    if (!on()) return null;
    const q = quick(); const c = contourGains(st.id, st.invert, opts(1));
    return {
      quick: st.quick ? q : null,
      full: c && q.map((v, i) => v + c[i]),
      wet: c && q.map((v, i) => v + c[i] * st.mix / 100),
      overrides: st.overrides,
      colors: LAYER_COLORS,
    };
  };
  const layer = (color, name, ...kids) => h('div', { class: 'layer', style: { '--layer': color } }, h('span', { class: 'layer-name' }, name), ...kids);
  const el = h('div', { class: 'geq-contour' },
    layer(LAYER_COLORS.quick, '1 · Quick curve', qSel),
    h('div', { class: 'layer-stack', style: { '--layer': LAYER_COLORS.contour } },
      layer(LAYER_COLORS.contour, '2 · Contour', sel, invBtn), mix, off, note),
    overrideRow);
  queueMicrotask(refresh);
  return { el, overlay, active: on, overrides: () => (on() ? st.overrides : null) };
}

export function geqView(scope, cfg) {
  // Every GEQ change made here keeps an unlocked boost limit open; locking pulls bands back to +6.
  scope.on(scope.client, 'value', (e) => { if (e.detail.local && /GEQ\\/.test(e.detail.path)) bumpBoost(); });
  const make = (g, name) => {
    const guard = { softMax: () => (boost.unlocked ? null : SAFE_BOOST), allowPast: askBoost, slew: 1, slewAbove: SAFE_BOOST };
    const faders = g.bands.map((b, i) => fader(scope, b, { vertical: true, compact: true, guard, label: GEQ_BANDS[i].replace(' Hz', '').replace(/(\.0)? kHz/, 'k') }));
    let drawSurface = null; let contour = null;
    contour = geqLayers(scope, g, () => {
      drawSurface?.refresh();
      const ov = contour?.overrides();
      faders.forEach((f, i) => f.classList.toggle('overridden', !!ov?.has(i)));
    });
    drawSurface = geqDraw(scope, g.bands, { overlay: contour.overlay, top: boostTop });
    // With a contour on, it re-fits itself to the new limit; otherwise bands above +6 are pulled down.
    scope.on(boost, 'change', () => { if (!contour.active()) enforceBoost(scope, g.bands); drawSurface.refresh(); });
    return h('div', { class: 'geq-block' },
      h('div', { class: 'row wrap' }, name ? h('h3', {}, name) : null, toggle(scope, g.enable), boostButton(scope)),
      contour.el,
      // Wide screens: each column of the drawing surface lines up with its fader. Phones: the faders wrap to two rows.
      h('div', { class: 'geq-stack' },
        drawSurface,
        h('div', { class: 'geq', role: 'group', 'aria-label': `${name || 'Stereo'} graphic EQ, 31 bands` }, faders)),
      h('div', { class: 'row' }, h('button', {
        class: 'btn ghost', type: 'button',
        onclick: () => { if (confirm('Set all 31 bands to 0 dB?')) g.bands.forEach((b) => scope.client.set(b.path, '0.0')); },
      }, 'Flatten all bands')));
  };
  const body = cfg.geq === 'dual'
    ? [make(MODULES.geq.left, 'Left'), make(MODULES.geq.right, 'Right')]
    : [make(MODULES.geq.stereo)];
  return panel('Graphic EQ', null, ...body,
    h('p', { class: 'hint' }, `Draw across the curve to shape several bands in one stroke. Use the faders for single bands: drag, or focus one and use the arrow keys (Shift for bigger steps). Double-click returns a band to 0 dB. A contour sets every band: the dashed line is the full contour, the solid line is it at the current dry/wet mix, and Offset flattens the whole curve in proportion: up raises the cuts until only boosts are left, down lowers the boosts until only cuts are left. Nothing clips. Bands you change by hand are ringed and listed under "Changed by hand"; tap one to put it back on the contour. Dry/wet and offset scale them along with the contour; picking another contour clears them. Off leaves the bands as they are. Boosts stop at +${SAFE_BOOST} dB until you unlock the boost limit.`));
}

// ---------- Parametric EQ (AutoEQ and output PEQs share this) ----------
// Output PEQs can zoom their graph to the band's crossover range. One choice for High, Mid and Low.
const PEQ_RANGE_KEY = 'pa2.peqrange';
function peqRange() {
  let id = null;
  try { id = localStorage.getItem(PEQ_RANGE_KEY); } catch { /* private mode */ }
  return PEQ_RANGES.find((r) => r.id === id) || PEQ_RANGES[0];
}
function followCrossover(scope, graph, xo) {
  const freq = { hp: NaN, lp: NaN };
  const follow = (k, p) => scope.sub(p.path, (v) => { freq[k] = /^out$/i.test(v) ? NaN : parseNumber(v, 'hz'); graph.setPass(freq.hp, freq.lp); });
  follow('hp', xo.hpFreq); follow('lp', xo.lpFreq);
}
function rangeToggle(graph) {
  const buttons = PEQ_RANGES.map((r) => h('button', { type: 'button', role: 'radio', title: r.title, onclick: () => {
    try { localStorage.setItem(PEQ_RANGE_KEY, r.id); } catch { /* private mode */ }
    show(r);
  } }, r.label));
  const show = (r) => { graph.setMargin(r.margin); buttons.forEach((b, i) => b.setAttribute('aria-checked', String(PEQ_RANGES[i] === r))); };
  show(peqRange());
  return h('div', { class: 'seg mini', role: 'radiogroup', 'aria-label': 'Graph range around the crossover points' }, buttons);
}

function peqEditor(scope, bands, enabledPath, xo = null) {
  let sel = 0;
  const detail = h('div', { class: 'peq-band' });
  const tabs = bands.map((b, i) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(i === 0), style: { '--band': bandColor(i) }, onclick: () => pick(i) }, String(i + 1)));
  const graph = peqGraph(scope, bands, { onSelect: (i) => pick(i, true), enabledPath });
  let bandScope = null;
  function pick(i, fromGraph) {
    sel = i;
    tabs.forEach((t, j) => t.setAttribute('aria-selected', String(j === i)));
    if (!fromGraph) graph.select(i);
    // Rebuild the band controls in their own scope so subscriptions don't pile up.
    bandScope?.dispose();
    bandScope = new scope.constructor(scope.client);
    const b = bands[i];
    const slopeOrQ = h('div', { class: 'slot' });
    const typeSel = choice(bandScope, b.type);
    const showQ = (type) => { slopeOrQ.replaceChildren(type === 'Bell' ? fader(bandScope, b.q) : fader(bandScope, b.slope)); };
    bandScope.sub(b.type.path, (v) => showQ(v));
    if (!slopeOrQ.firstChild) showQ('Bell');
    detail.style.setProperty('--band', bandColor(i));
    detail.replaceChildren(typeSel, fader(bandScope, b.freq), fader(bandScope, b.gain), slopeOrQ);
  }
  scope.add(() => bandScope?.dispose());
  pick(0);
  if (xo) followCrossover(scope, graph, xo);
  return [graph, h('div', { class: 'band-tabs', role: 'tablist', 'aria-label': 'EQ band' }, h('span', { class: 'field-label' }, 'Band'), tabs), detail];
}

export function autoEqView(scope) {
  const m = MODULES.autoeq;
  return panel('AutoEQ', [toggle(scope, m.enable)],
    choice(scope, m.mode, { label: 'Response', labels: { AutoEQ: 'AutoEQ curve' } }),
    ...peqEditor(scope, m.bands, m.enable.path),
    h('p', { class: 'hint' }, 'Run the AutoEQ measurement from the PA2 front panel or wizard. Editing a band switches the response to Manual.'));
}

export function outputView(scope, band, section, cfg) {
  const o = MODULES.outputs[band];
  const tabs = h('div', { class: 'seg', role: 'tablist' },
    ['peq', 'lim', 'delay'].map((s) => h('a', { href: `#/out/${band}/${s}`, role: 'tab', 'aria-selected': String(s === section) }, { peq: 'PEQ', lim: 'Limiter', delay: 'Alignment delay' }[s])));
  let body; let range = null;
  if (section === 'lim') {
    body = [h('div', { class: 'controls' }, fader(scope, o.lim.threshold), fader(scope, o.lim.overeasy))];
  } else if (section === 'delay') {
    body = [h('div', { class: 'controls' }, fader(scope, o.delay.amount)),
      h('p', { class: 'hint', id: 'dist' }, '')];
    const dist = body[1];
    scope.sub(o.delay.amount.path, (v) => { const ms = parseNumber(v, 'ms'); dist.textContent = Number.isFinite(ms) ? `≈ ${(ms * 0.343).toFixed(2)} m / ${(ms * 1.125).toFixed(2)} ft of path length at 20 °C` : ''; });
  } else {
    const editor = peqEditor(scope, o.peq.bands, o.peq.enable.path, MODULES.xover.band(cfg.xoBand(band)));
    range = rangeToggle(editor[0]);
    body = [...editor,
      h('div', { class: 'row' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => scope.client.set(o.peq.flatten.path, 'Flat') }, 'Flatten'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => scope.client.set(o.peq.flatten.path, 'Restore') }, 'Restore'))];
  }
  const en = { peq: o.peq.enable, lim: o.lim.enable, delay: o.delay.enable }[section];
  return panel(`${band} outputs`, [toggle(scope, en)], h('div', { class: 'out-tabs' }, tabs, range), ...body);
}

// ---------- AFS ----------
// Graph-first, like the crossover: the 12 notch filters are handles on the graph, chips list the ones
// in use, and the panel below tunes the selected one.
//
// The PA2 sets notch depths only by itself: a hand-written Band_N_Gain reads back "-" (tested on
// firmware 1.2.0.1, AFS on and off). So notches are placed the way the PA2's own AFS wizard does it,
// by ring-out: Fixed mode with all 12 filters fixed while the system is pushed into feedback, then the
// fixed count is lowered to what was found and AFS goes back to Live (DriveRack PA2 manual, AFS).
// Frequency and Q of a placed notch are kept when written, so those can be fine-tuned here.
const AFS_SEL_KEY = 'pa2.afssel';
// A ring-out in progress survives leaving and reopening the page (the PA2 stays in it meanwhile).
let ringOut = null; // { prevFixed, prevMode, before: Set of slots in use at the start }
let afsWizardBefore = null; // slots in use when the PA2's wizard was started from here
// Placing a notch by hand: AFS can't be told to add one, so a steady test tone at the target makes it
// place one, which is then moved exactly onto the target frequency and width.
// { target, q, prevFixed, prevMode, before: Map slot → freq, caught, tone, level }
let capture = null;
let placeDraft = { freq: 1000, q: 12, tone: true, level: -24 };
export function afsView(scope) {
  const { client } = scope;
  const m = MODULES.afs;
  const st = m.filters.map(() => ({ freq: NaN, gain: NaN, q: NaN }));
  let fixed = 0; let mode = ''; let sel = -1;
  try { sel = parseInt(sessionStorage.getItem(AFS_SEL_KEY), 10); } catch { /* none */ }
  if (!(sel >= 0 && sel < 12)) sel = -1;
  const isFixed = (i) => isFixedSlot(i, fixed);
  const usedSlots = () => st.map((_, i) => i).filter((i) => isUsed(st[i]));

  const graph = afsGraph(scope, {
    state: () => st,
    isFixed,
    selected: () => sel,
    onSelect: (i) => select(i),
    lockDepth: true,
    onMove: (i, freq) => {
      if (freq !== st[i].freq) { st[i].freq = freq; client.set(m.filters[i].freq.path, formatForDevice(freq, 'hz')); refresh(); }
    },
    onQ: (i, q) => { if (q !== st[i].q) { st[i].q = q; client.set(m.filters[i].q.path, formatForDevice(q, 'q')); refresh(); } },
    onAdd: (freq) => {
      if (ringOut || capture || (wizState && wizState !== 'Inactive')) return;
      placeDraft.freq = Math.round(freq); ringStep = 'place'; renderRing();
      ringEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
  });

  // ---- ring-out ----
  const ringEl = h('div', { class: 'afs-ring' });
  const setFixed = (n) => { fixed = n; client.set(m.fixed.path, String(n)); };
  function startRing(fresh) {
    if (fresh) client.trigger(m.clearAll.path, m.clearAll.value);
    ringOut = { prevFixed: fixed, prevMode: mode || 'Live', before: new Set(fresh ? [] : usedSlots()) };
    client.set(m.enable.path, 'On');
    setFixed(12);
    client.set(m.mode.path, 'Fixed');
    renderRing(); refresh();
  }
  function finishRing() {
    // Keep every notch found as fixed: the fixed region must reach down to the lowest slot in use.
    // Notches that were live before the ring-out don't count: they stay live unless they sit between
    // fixed ones.
    const used = usedSlots().filter((i) => !ringOut.before.has(i) || isFixedSlot(i, ringOut.prevFixed));
    const keep = used.length ? 12 - Math.min(...used) : ringOut.prevFixed;
    const found = usedSlots().filter((i) => !ringOut.before.has(i)).length;
    setFixed(keep);
    client.set(m.mode.path, 'Live');
    ringOut = null;
    toast(`Ring-out done: ${found} new notch${found === 1 ? '' : 'es'}, ${keep} fixed filter${keep === 1 ? '' : 's'} kept, AFS back to Live for the show.`);
    renderRing(); refresh();
  }
  function cancelRing() {
    setFixed(ringOut.prevFixed);
    client.set(m.mode.path, ringOut.prevMode);
    ringOut = null;
    toast('Ring-out stopped. Settings are back as before; notches found so far stay until cleared.');
    renderRing(); refresh();
  }
  // ---- place a notch by hand (test-tone capture) ----
  function startCapture() {
    const d = placeDraft;
    capture = {
      target: d.freq, q: d.q, tone: d.tone, level: d.level, caught: -1,
      prevFixed: fixed, prevMode: mode || 'Live', prevContent: client.values.get(m.content.path),
      before: new Map(usedSlots().map((i) => [i, st[i].freq])),
    };
    client.set(m.enable.path, 'On');
    // Music mode is built to leave sustained notes alone, so it may never take a steady tone for feedback.
    client.set(m.content.path, 'Speech');
    setFixed(12);
    client.set(m.mode.path, 'Fixed');
    if (d.tone && !startTone(d.freq, d.level, 90, () => renderRing())) toast('This browser can’t play a test tone. Play one from another source.', 'warn');
    renderRing(); refresh();
  }
  function finishCapture() {
    const c = capture; const i = c.caught;
    stopTone();
    capture = null;
    if (i >= 0) {
      client.set(m.filters[i].freq.path, formatForDevice(c.target, 'hz'));
      client.set(m.filters[i].q.path, formatForDevice(c.q, 'q'));
    }
    setFixed(i >= 0 ? fixedCountToKeep([i], c.prevFixed) : c.prevFixed);
    client.set(m.mode.path, c.prevMode);
    if (c.prevContent) client.set(m.content.path, c.prevContent);
    if (i >= 0) { select(i); toast(`Notch placed at ${formatDisplay(c.target, 'hz')} in filter ${i + 1}, fixed. AFS is back in ${c.prevMode} mode.`); }
    ringStep = 'idle'; renderRing(); refresh();
  }
  function cancelCapture(quiet) {
    if (!capture) return;
    stopTone(true);
    setFixed(capture.prevFixed);
    client.set(m.mode.path, capture.prevMode);
    if (capture.prevContent) client.set(m.content.path, capture.prevContent);
    capture = null;
    if (!quiet) toast('Stopped. AFS settings are back as before; a notch already caught stays until cleared.');
    ringStep = 'idle'; renderRing(); refresh();
  }
  scope.add(() => cancelCapture(true)); // never leave a tone playing or AFS in Fixed mode behind a closed page
  const captureEl = h('p', { class: 'afs-ring-found' });
  function renderCaptureStatus() {
    if (!capture) return;
    if (capture.caught < 0) {
      const p = pickCaught(st, capture.before, capture.target);
      if (p >= 0) { capture.caught = p; renderRing(); return; }
    }
    const i = capture.caught;
    captureEl.textContent = i < 0
      ? `Waiting for AFS to catch ${formatDisplay(capture.target, 'hz')}…`
      : `Caught in filter ${i + 1} at ${formatDisplay(st[i].freq, 'hz')}, depth ${formatDisplay(st[i].gain, 'db')}`;
  }

  let ringStep = 'idle'; // idle → prepare → (ringOut set) running; idle → place → (capture set) capture
  if (ringOut) ringStep = 'running';
  const foundEl = h('p', { class: 'afs-ring-found' });
  function renderFound() {
    const before = ringOut?.before || afsWizardBefore;
    if (!before) return;
    const fresh = usedSlots().filter((i) => !before.has(i)).sort((a, b) => st[a].freq - st[b].freq);
    const free = 12 - usedSlots().length;
    foundEl.textContent = fresh.length
      ? `Found ${fresh.length}: ${fresh.map((i) => formatDisplay(st[i].freq, 'hz')).join(', ')} · ${free} filter${free === 1 ? '' : 's'} left`
      : `Listening… no feedback caught yet · ${free} filter${free === 1 ? '' : 's'} left`;
    if (free === 0) foundEl.textContent += '. All filters are used: lower the faders.';
  }
  function renderRing() {
    if (ringOut) ringStep = 'running';
    else if (capture) ringStep = 'capture';
    else if (ringStep === 'running' || ringStep === 'capture') ringStep = 'idle';
    ringEl.dataset.step = ringStep;
    if (ringStep === 'idle') {
      if (wizState && wizState !== 'Inactive') {
        if (isAfsWizardState(wizState)) { renderWizard(); return; }
        ringEl.replaceChildren(h('span', { class: 'hint' }, `Another wizard is running on the PA2 (${wizState}). Finish it there first.`));
        return;
      }
      ringEl.replaceChildren(
        h('button', { class: 'btn', type: 'button', onclick: startWizard }, 'AFS wizard…'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => { ringStep = 'prepare'; renderRing(); } }, 'Manual ring-out…'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: () => { ringStep = 'place'; renderRing(); } }, 'Place a notch…'),
        h('span', { class: 'hint' }, 'The PA2’s own wizard: it sets the fixed filters while you raise the faders, then switches AFS to Live. Manual ring-out does the same steps from here. Place a notch puts one on a frequency you choose.'));
      return;
    }
    if (ringStep === 'place') {
      const d = placeDraft;
      const numIn = (key, min, max, step, label) => h('label', { class: 'afs-num' }, label,
        h('input', { type: 'number', min, max, step, value: d[key], onchange: (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) d[key] = Math.max(min, Math.min(max, v)); e.target.value = d[key]; } }));
      const lvlOut = h('output', {}, `${d.level} dBFS`);
      ringEl.replaceChildren(
        h('h3', {}, 'Place a notch'),
        h('p', {}, 'The PA2 only lets AFS create notches, so openPA2 plays a steady sine at your frequency. AFS takes it for feedback and notches it in a fixed filter, and openPA2 then moves that notch exactly onto your frequency and width.'),
        h('div', { class: 'row' }, numIn('freq', 20, 20000, 1, 'Frequency (Hz)'), numIn('q', 0.5, 128, 0.5, 'Q')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.tone, onchange: (e) => { d.tone = e.target.checked; } }), ' Play the tone from this device (its audio output must reach a PA2 input)'),
        h('label', { class: 'afs-num' }, 'Tone level', h('input', { type: 'range', min: -50, max: -6, step: 1, value: d.level, oninput: (e) => { d.level = +e.target.value; lvlOut.textContent = `${d.level} dBFS`; } }), lvlOut),
        h('p', { class: 'hint' }, 'Keep the system at a moderate level: the tone goes through the PA. Without this device’s tone, play a sine at the frequency from any generator into the mixer.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', onclick: startCapture }, 'Start'),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => { ringStep = 'idle'; renderRing(); } }, 'Cancel')));
      return;
    }
    if (ringStep === 'capture') {
      const c = capture;
      renderCaptureStatus();
      const playing = toneRunning();
      const lvlOut = h('output', {}, `${c.level} dBFS`);
      ringEl.dataset.step = 'capture';
      ringEl.replaceChildren(
        h('h3', {}, `Placing a notch at ${formatDisplay(c.target, 'hz')}`),
        h('p', {}, c.caught < 0
          ? 'AFS is on, in Fixed mode with Speech content (the quickest to react), listening. Bring the tone up slowly at the mixer until AFS notches it; it usually takes a second or two once the tone is clearly audible.'
          : 'Caught. AFS may cut deeper if the tone keeps going. Press Keep when the depth is right: the tone stops and the notch moves onto your frequency and Q.'),
        captureEl,
        c.tone ? h('div', { class: 'row' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => { if (toneRunning()) stopTone(); else startTone(c.target, c.level, 90, () => renderRing()); renderRing(); } }, playing ? 'Stop tone' : 'Play tone'),
          h('label', { class: 'afs-num' }, 'Level', h('input', { type: 'range', min: -50, max: -6, step: 1, value: c.level, oninput: (e) => { c.level = placeDraft.level = +e.target.value; lvlOut.textContent = `${c.level} dBFS`; setTone(0, c.level); } }), lvlOut)) : null,
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', disabled: c.caught < 0, onclick: finishCapture }, 'Keep'),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => cancelCapture() }, 'Cancel')));
      return;
    }
    if (ringStep === 'prepare') {
      let fresh = false;
      ringEl.replaceChildren(
        h('h3', {}, 'Manual ring-out'),
        h('ol', {},
          h('li', {}, 'Set up mics and monitors as for the show, and keep the mics quiet.'),
          h('li', {}, 'Turn the mic channels or main faders down to a safe level.'),
          h('li', {}, 'Press Start: AFS switches on, in Fixed mode with all 12 filters fixed.')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', onchange: (e) => { fresh = e.target.checked; } }), ' Start fresh: clear all existing notches first'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', onclick: () => startRing(fresh) }, 'Start'),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => { ringStep = 'idle'; renderRing(); } }, 'Cancel')));
      return;
    }
    renderFound();
    ringEl.replaceChildren(
      h('h3', {}, 'Manual ring-out: listening'),
      h('p', {}, 'Raise the faders slowly. When a tone starts to ring, AFS notches it within a moment; keep going. Stop about 5 dB above your show level, or when the filters run out. Feedback can get loud: go slowly and keep a hand on the fader.'),
      foundEl,
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'button', onclick: finishRing }, 'Done'),
        h('button', { class: 'btn ghost', type: 'button', onclick: cancelRing }, 'Cancel')),
      h('p', { class: 'hint' }, 'Done keeps what was found as fixed filters, sets the rest to Live and switches AFS to Live. Bring the faders back to show level first.'));
  }

  // ---- the PA2's own AFS wizard (afs-wizard.js) ----
  let wizState = ''; let wizStartTimer = 0;
  scope.add(() => clearTimeout(wizStartTimer));
  const wizEvent = (e) => client.set(WIZARD.event, e);
  function startWizard() {
    afsWizardBefore = new Set(usedSlots());
    client.set(WIZARD.state, 'StartAFS');
    clearTimeout(wizStartTimer);
    wizStartTimer = setTimeout(() => {
      if (scope.alive !== false && !isAfsWizardState(wizState)) toast('The PA2 didn’t start its AFS wizard. Use Manual ring-out instead.', 'warn');
    }, 4000);
  }
  function renderWizard() {
    const w = AFS_WIZARD_STATES[wizState];
    const btn = (text, onclick, cls = 'btn') => h('button', { class: cls, type: 'button', onclick }, text);
    const answer = (v) => { client.set(WIZARD.choice, v); wizEvent('Next'); };
    let body = null; let actions = [];
    switch (w.kind) {
      case 'next': actions = [btn('Done, next', () => wizEvent('Next'), 'btn primary')]; break;
      case 'yesno': actions = [btn('Yes', () => answer('Yes'), 'btn primary'), btn('No', () => answer('No'))]; break;
      case 'filters': body = fader(scope, m.fixed); actions = [btn('Next', () => wizEvent('Next'), 'btn primary')]; break;
      case 'type': body = choice(scope, m.content); actions = [btn('Next', () => wizEvent('Next'), 'btn primary')]; break;
      case 'gainup':
        body = h('div', {}, h('p', {}, 'AFS notches each ring as a fixed filter; new ones light up on the graph. Feedback can get loud: go slowly and keep a hand on the fader. The PA2 moves on by itself when the fixed filters are full.'), foundEl);
        actions = [btn('Stop here', () => wizEvent('Next'), 'btn primary')];
        break;
      case 'done': actions = [btn('Close', () => { afsWizardBefore = null; renderRing(); refresh(); }, 'btn primary')]; break;
      default: body = h('p', { class: 'hint' }, 'Waiting for the PA2…');
    }
    if (w.kind === 'gainup') renderFound();
    const back = !['StartAFS', 'AFSComplete', 'GainStop'].includes(wizState) ? btn('Back', () => wizEvent('Previous'), 'btn ghost') : null;
    const exit = w.kind !== 'done' ? btn('Exit wizard', () => wizEvent('Exit'), 'btn ghost') : null;
    ringEl.dataset.step = 'wizard';
    ringEl.replaceChildren(
      h('h3', {}, 'AFS wizard'),
      h('p', { class: 'afs-wiz-heading' }, w.heading),
      body,
      h('div', { class: 'row' }, ...actions, back, exit),
      h('p', { class: 'hint' }, 'This runs on the PA2 itself, the same wizard as in the official app and on the front panel.'));
  }

  // ---- chips + selected notch ----
  const chipsEl = h('div', { class: 'afs-chips', role: 'tablist', 'aria-label': 'AFS notches' });
  const panelEl = h('div', { class: 'xo-panel afs-panel' });
  const countEl = h('span', { class: 'afs-count' });
  let panelScope = null;
  scope.add(() => panelScope?.dispose());

  function refresh() {
    const used = usedSlots().sort((a, b) => st[a].freq - st[b].freq);
    const nFixed = used.filter(isFixed).length;
    countEl.textContent = `${used.length} of 12 in use · ${nFixed} fixed, ${used.length - nFixed} live · ${fixed ? `slots ${13 - fixed}–12 fixed` : 'all live'}${mode ? ` · ${mode} mode` : ''}`;
    chipsEl.replaceChildren(...used.map((i) => h('button', {
      type: 'button', role: 'tab', class: `afs-chip ${isFixed(i) ? 'fixed' : 'live'}${(ringOut?.before || afsWizardBefore) && !(ringOut?.before || afsWizardBefore).has(i) ? ' new' : ''}`, 'aria-selected': String(i === sel),
      style: { '--band': bandColor(i) }, onclick: () => select(i),
      title: `Filter ${i + 1}, ${isFixed(i) ? 'fixed' : 'live'}`,
    }, h('span', { class: 'chip-n' }, String(i + 1)),
    h('span', { class: 'chip-sum' }, `${formatDisplay(st[i].freq, 'hz').replace(' Hz', '').replace(' kHz', 'k')} · ${st[i].gain.toFixed(1)}`),
    h('span', { class: 'chip-kind' }, isFixed(i) ? 'F' : 'L'))));
    if (sel >= 0 && !isUsed(st[sel])) sel = -1;
    if (panelEl.key !== panelKey()) renderPanel();
    renderFound();
    renderCaptureStatus();
    graph.redraw();
  }
  function select(i) {
    sel = i;
    try { sessionStorage.setItem(AFS_SEL_KEY, String(i)); } catch { /* ignore */ }
    renderPanel(); refresh();
  }
  const panelKey = () => (sel < 0 || !isUsed(st[sel]) ? 'none' : `${sel}:${isFixed(sel)}`);
  function renderPanel() {
    panelScope?.dispose();
    panelScope = new Scope(client);
    const i = sel;
    panelEl.key = panelKey();
    if (i < 0 || !isUsed(st[i])) {
      panelEl.style.removeProperty('--band');
      panelEl.replaceChildren(h('p', { class: 'hint' }, 'Select a notch on the graph or below to fine-tune its frequency and width.'));
      return;
    }
    const f = m.filters[i];
    panelEl.style.setProperty('--band', bandColor(i));
    const bw = h('span', { class: 'hint afs-bw' });
    panelScope.sub(f.q.path, (v) => { const q = parseFloat(v); bw.textContent = Number.isFinite(q) ? `≈ 1/${Math.max(1, Math.round(1 / octavesOfQ(q)))} octave` : ''; });
    const depth = h('output', { class: 'afs-depth' });
    panelScope.sub(f.gain.path, (v) => { depth.textContent = formatDisplay(parseNumber(v, 'db'), 'db'); });
    const row = (name, el, tools) => h('div', { class: 'xo-row' }, h('span', { class: 'xo-row-label' }, name), el, h('div', { class: 'xo-tools' }, tools));
    panelEl.replaceChildren(
      h('div', { class: 'afs-panel-head' }, h('span', { class: 'chip-n' }, `Filter ${i + 1} · ${isFixed(i) ? 'fixed' : 'live'}`)),
      row('Frequency', fader(panelScope, f.freq, { compact: true })),
      row('Q', fader(panelScope, f.q, { compact: true }), bw),
      row('Depth', depth, h('span', { class: 'hint afs-bw' }, 'set by AFS')),
      ...(isFixed(i) ? [] : [h('p', { class: 'hint' }, 'Live: AFS may move or reuse this filter when it finds new feedback, and lifts it after the lift time when Live Lift is on.')]));
  }

  m.filters.forEach((f, i) => {
    scope.sub(f.freq.path, (v) => { st[i].freq = parseNumber(v, 'hz'); refresh(); });
    scope.sub(f.gain.path, (v) => { st[i].gain = parseNumber(v, 'db'); refresh(); });
    scope.sub(f.q.path, (v) => { st[i].q = parseFloat(v); refresh(); });
  });
  scope.sub(m.fixed.path, (v) => { fixed = Math.max(0, Math.min(12, parseInt(v, 10) || 0)); refresh(); });
  scope.sub(m.mode.path, (v) => { mode = v; refresh(); });
  renderPanel(); renderRing();
  scope.sub(WIZARD.state, (v) => {
    if (v === 'Inactive' && isAfsWizardState(wizState)) {
      toast(wizState === 'AFSComplete' ? 'AFS wizard complete: fixed filters set, AFS is Live.' : 'AFS wizard closed.');
      afsWizardBefore = null;
    }
    wizState = v;
    if (isAfsWizardState(v)) clearTimeout(wizStartTimer);
    if (!['prepare', 'place', 'capture'].includes(ringStep) && !ringOut && !capture) renderRing();
    refresh();
  });

  return h('section', { class: 'editor afs' },
    h('header', { class: 'ed-head' }, h('h2', {}, 'Feedback suppression'), h('div', { class: 'ed-tools' }, h('a', { class: 'btn ghost small', href: '#/afstest' }, 'Notch tests'), toggle(scope, m.enable))),
    h('div', { class: 'xo-sticky' }, graph, countEl, chipsEl),
    ringEl,
    panelEl,
    h('div', { class: 'controls' },
      choice(scope, m.mode), choice(scope, m.content),
      fader(scope, m.fixed), fader(scope, m.liftTime, { label: 'Lift after' })),
    h('div', { class: 'row' }, actionButton(scope, m.clearLive), actionButton(scope, m.clearAll, { confirmText: 'Clear all AFS filters, including fixed ones?' }), toggle(scope, m.liftEnable)),
    h('p', { class: 'hint' }, 'Filled handles are fixed notches: they stay put. Rings with dashed curves are live: AFS places and moves them during the show. The PA2 sets notch depths itself; drag a notch sideways to move it, and drag its Q handle (right = narrower) to change its width.'));
}

export function subView(scope) {
  const m = MODULES.sub;
  return panel('Subharmonic synth', [toggle(scope, m.enable)],
    h('div', { class: 'controls' }, fader(scope, m.amount), fader(scope, m.lows), fader(scope, m.highs)));
}

export function compView(scope) {
  const m = MODULES.comp;
  return panel('Compressor', [toggle(scope, m.enable)],
    h('div', { class: 'controls' }, fader(scope, m.threshold), fader(scope, m.ratio), fader(scope, m.gain), fader(scope, m.overeasy)),
    h('div', { class: 'row' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => scope.client.set(m.ratio.path, 'Inf:1') }, 'Ratio ∞ : 1 (limit)')));
}

export function inDelayView(scope) {
  const m = MODULES.indelay;
  const note = h('p', { class: 'hint' });
  scope.sub(m.amount.path, (v) => { const ms = parseNumber(v, 'ms'); note.textContent = Number.isFinite(ms) ? `Aligns the PA with a backline ${(ms * 0.343).toFixed(1)} m (${(ms * 1.125).toFixed(1)} ft) behind it.` : ''; });
  return panel('Input delay', [toggle(scope, m.enable)], h('div', { class: 'controls' }, fader(scope, m.amount)), note);
}

// ---------- Crossover ----------
// The graph is the editor: drag a band's HP/LP handles sideways and its gain handle up and down.
// Below it, one compact panel shows the selected band's exact values. On phones the graph and band
// selector stay pinned while the panel scrolls.
//
// Every write goes through xoverSafety (safety.js): locked until unlocked, protective high-pass floors,
// gain ceiling, ramped increases, revert, panic mute. Neighbouring bands share a crossover point (a
// band's low-pass and the next band's high-pass); each pair has a "follow" link, on by default.
const LINKS_KEY = (client) => `pa2.xolinks.${client.host || 'unit'}`;
const SEL_KEY = 'pa2.xosel';

export function xoverView(scope, cfg) {
  const { client } = scope;
  const safe = xoverSafety(scope, cfg);
  const order = ['Low', 'Mid', 'High'].filter((b) => cfg.outputs.includes(b));
  const bands = order.map((name) => ({ name, x: MODULES.xover.band(cfg.xoBand(name)) }));
  const label = (b) => (cfg.monoSub && b === 'Low' ? 'Low (mono sub)' : b);
  let links = {};
  try { links = JSON.parse(localStorage.getItem(LINKS_KEY(client)) || '{}'); } catch { /* defaults */ }
  const pairKey = (i) => `${bands[i].name}-${bands[i + 1].name}`;
  const isLinked = (i) => links[pairKey(i)] !== false;
  let sel = 0;
  try { sel = Math.min(bands.length - 1, Math.max(0, parseInt(sessionStorage.getItem(SEL_KEY), 10) || 0)); } catch { /* 0 */ }

  // Current numeric values per band (for guards), kept in sync with the unit.
  const cur = bands.map(() => ({}));
  const pairBelow = (i) => (i > 0 ? i - 1 : null); // shared with the band below: this band's high-pass
  const pairAbove = (i) => (i < bands.length - 1 ? i : null); // shared with the band above: this band's low-pass
  // A linked low-pass also moves the upper band's high-pass, so it gets that high-pass's protection.
  const lpGuard = (i) => {
    const pa = pairAbove(i);
    if (pa == null) return safe.plainGuard();
    const up = safe.hpGuard(bands[i + 1].name);
    return { ...up, softMin: () => (isLinked(pa) ? up.softMin() : null) };
  };
  const freqGuard = (i, kind) => (kind === 'hp' ? safe.hpGuard(bands[i].name) : lpGuard(i));
  const writeFreq = (i, kind, hz) => {
    const f = formatForDevice(hz, 'hz');
    const b = bands[i];
    client.set(kind === 'hp' ? b.x.hpFreq.path : b.x.lpFreq.path, f);
    const pair = kind === 'hp' ? pairBelow(i) : pairAbove(i);
    if (pair != null && isLinked(pair)) client.set(kind === 'hp' ? bands[i - 1].x.lpFreq.path : bands[i + 1].x.hpFreq.path, f);
  };

  const graph = xoverGraph(scope, {
    bands,
    selected: () => sel,
    onSelect: (i) => select(i),
    onFreq: (i, kind, hz) => {
      const v = safe.dragValue(freqGuard(i, kind), kind === 'hp' ? cur[i].hpFreq : cur[i].lpFreq, hz);
      if (v != null) writeFreq(i, kind, v);
    },
    onGain: (i, db) => {
      const v = safe.dragValue(safe.gainGuard(bands[i].name), cur[i].gain, db);
      if (v == null) return;
      client.set(bands[i].x.gain.path, formatForDevice(v, 'db'));
      safe.noteBandGain(bands[i].name, v);
    },
  });

  // Band selector chips with a one-line summary each.
  const chips = bands.map((b, i) => {
    const sum = h('span', { class: 'chip-sum' });
    const chip = h('button', { type: 'button', role: 'tab', class: `xo-chip band-${b.name.toLowerCase()}`, onclick: () => select(i) },
      h('span', { class: 'chip-name' }, label(b.name)), sum);
    chip.sum = sum;
    return chip;
  });
  const summary = (i) => {
    const c = cur[i];
    const f = (v) => (Number.isFinite(v) ? formatDisplay(v, 'hz').replace(' Hz', '').replace(' kHz', 'k') : 'Out');
    chips[i].sum.textContent = `${f(c.hpFreq)}–${f(c.lpFreq)} · ${Number.isFinite(c.gain) ? formatDisplay(c.gain, 'db') : '—'}${c.polarity === 'Inverted' ? ' · inv' : ''}`;
  };

  bands.forEach((b, i) => {
    for (const [k, p] of Object.entries(b.x)) {
      scope.sub(p.path, (v) => {
        let n = v;
        if (k === 'hpFreq' || k === 'lpFreq') n = /^out$/i.test(v) ? NaN : parseNumber(v, 'hz');
        else if (k === 'gain') n = parseNumber(v, 'db');
        cur[i][k] = n;
        graph.setBand(i, k, n);
        summary(i);
      });
    }
  });

  // ---- selected band panel (compact) ----
  const panelEl = h('div', { class: 'xo-panel' });
  let panelScope = null;
  scope.add(() => panelScope?.dispose());
  function select(i) {
    sel = i;
    try { sessionStorage.setItem(SEL_KEY, String(i)); } catch { /* ignore */ }
    chips.forEach((c, j) => c.setAttribute('aria-selected', String(j === i)));
    graph.redraw();
    renderPanel();
  }
  function linkBox(pair, partnerText) {
    const key = pairKey(pair);
    return h('label', { class: 'check xo-link' },
      h('input', {
        type: 'checkbox', checked: isLinked(pair),
        onchange: (e) => {
          links[key] = e.target.checked;
          try { localStorage.setItem(LINKS_KEY(client), JSON.stringify(links)); } catch { /* ignore */ }
          toast(e.target.checked ? `${key.replace('-', ' and ')} crossover point linked: the next change sets both.` : `${key.replace('-', ' and ')} filters unlinked.`);
        },
      }), ` Follow ${partnerText}`);
  }
  function renderPanel() {
    panelScope?.dispose();
    panelScope = new Scope(client);
    const ps = panelScope;
    const i = sel; const b = bands[i];
    const pb = pairBelow(i); const pa = pairAbove(i);
    const outBtn = (p, which) => h('button', {
      class: 'btn ghost small', type: 'button', title: `Turn the ${which} filter off`,
      onclick: () => { if (safe.allowOut(b.name, which)) client.set(p.path, 'Out'); },
    }, 'Out');
    const typeGuardLP = (v, c) => (pa != null && isLinked(pa) ? safe.typeGuard(bands[i + 1].name, 'HP')(v, c) : safe.typeGuard(b.name, 'LP')(v, c));
    const row = (name, kind) => {
      const fp = kind === 'hp' ? b.x.hpFreq : b.x.lpFreq;
      const tp = kind === 'hp' ? b.x.hpType : b.x.lpType;
      const pair = kind === 'hp' ? pb : pa;
      const partnerType = pair != null ? (kind === 'hp' ? bands[i - 1].x.lpType.path : bands[i + 1].x.hpType.path) : null;
      return h('div', { class: 'xo-row' },
        h('span', { class: 'xo-row-label' }, name),
        fader(ps, fp, { label: `${b.name} ${name}`, compact: true, guard: freqGuard(i, kind), sender: (v) => writeFreq(i, kind, v) }),
        h('div', { class: 'xo-tools' },
          choice(ps, tp, { label: `${name} type`, select: true, guard: kind === 'hp' ? safe.typeGuard(b.name, 'HP') : typeGuardLP, also: () => (pair != null && isLinked(pair) ? [partnerType] : []) }),
          outBtn(fp, kind === 'hp' ? 'HP' : 'LP'),
          pair != null ? linkBox(pair, kind === 'hp' ? `${bands[i - 1].name} low-pass` : `${bands[i + 1].name} high-pass`) : null));
    };
    panelEl.className = `xo-panel band-${b.name.toLowerCase()}`;
    panelEl.replaceChildren(
      row('High-pass', 'hp'),
      row('Low-pass', 'lp'),
      h('div', { class: 'xo-row' },
        h('span', { class: 'xo-row-label' }, 'Gain'),
        fader(ps, b.x.gain, { label: `${b.name} gain`, compact: true, guard: safe.gainGuard(b.name), onValue: (v) => safe.noteBandGain(b.name, v) }),
        h('div', { class: 'xo-tools' }, choice(ps, b.x.polarity, { label: 'Polarity', labels: { Normal: 'Normal', Inverted: 'Inverted' }, guard: safe.typeGuard(b.name, 'polarity') }))));
  }

  const format = h('span', { class: 'xo-format', title: 'Output configuration, set in the PA2’s setup wizard' });
  const fallbackFormat = `${bands.length}-way${cfg.monoSub ? ', mono sub' : ''}`;
  format.textContent = fallbackFormat;
  scope.sub(DEVICE.outputFormat, (v) => { format.textContent = v || fallbackFormat; });
  safe.masterFader.classList.add('compact');

  select(sel);
  return h('section', { class: 'editor xover', 'data-locked': 'true' },
    h('header', { class: 'ed-head' }, h('h2', {}, 'Crossover'), format, h('div', { class: 'ed-tools' }, safe.lockButton)),
    safe.statusLine,
    h('div', { class: 'xo-sticky' }, graph, h('div', { class: 'xo-chips', role: 'tablist', 'aria-label': 'Band' }, chips)),
    panelEl,
    h('div', { class: 'xo-row master-row' }, h('span', { class: 'xo-row-label' }, 'Master'), safe.masterFader,
      h('span', { class: 'hint' }, 'All bands together; bottom = mute')),
    safe.limitsPanel);
}

// ---------- RTA + generator ----------
export function rtaView(scope) {
  const r = MODULES.rta; const g = MODULES.gen;
  const graph = rtaGraph();
  scope.sub(r.bars, (v) => graph.update(String(v).trim().split(/\s+/).map(Number)));
  return panel('RTA and signal generator', null, graph,
    h('div', { class: 'controls' }, choice(scope, r.rate), fader(scope, r.offset)),
    h('h3', {}, 'Signal generator'),
    h('div', { class: 'controls' }, choice(scope, g.mode), fader(scope, g.level)),
    h('p', { class: 'hint warn' }, 'The generator plays through the PA. Start low.'));
}

// ---------- Meters + mutes (side rail) ----------
export function metersRail(scope, cfg) {
  const ins = MODULES.meters.inputs.map((p) => meterBar(scope, p));
  const outs = [];
  const outLabels = { High: 'Hi', Mid: 'Mid', Low: 'Lo' };
  // Side by side, so Low to High from left to right. The unit's meter channels count from High (1, 2).
  ['Low', 'Mid', 'High'].forEach((b) => {
    if (!cfg.outputs.includes(b)) return;
    const o = MODULES.outputs[b];
    [0, 1].forEach((lr) => {
      const p = MODULES.meters.outputs[BANDS.indexOf(b) * 2 + lr];
      const m = meterBar(scope, p, `${outLabels[b]} ${lr ? 'R' : 'L'}`);
      const mute = toggle(scope, lr ? o.muteR : o.muteL, { label: 'M', cls: 'mute' });
      mute.title = `Mute ${b} ${lr ? 'right' : 'left'}`;
      outs.push(h('div', { class: 'mt-strip' }, m, mute));
    });
  });
  const all = cfg.outputs.flatMap((b) => [MODULES.outputs[b].muteL.path, MODULES.outputs[b].muteR.path]);
  // MUTE: one toggle for every output. Lit when all outputs are muted. Turning it off unmutes only the
  // outputs it muted, so a channel you had muted on its own stays muted.
  const panic = h('button', { class: 'toggle mute mute-all', type: 'button', 'aria-pressed': 'false' }, h('span', { class: 'led' }), h('span', { class: 'tg-label' }, 'MUTE'));
  let mutedByMe = [];
  const isOn = (p) => /^on$/i.test(scope.client.values.get(p) || '');
  const syncPanic = () => { const on = all.every(isOn); panic.classList.toggle('on', on); panic.setAttribute('aria-pressed', String(on)); panic.title = on ? 'Unmute the outputs MUTE muted' : 'Mute every output now'; };
  all.forEach((p) => scope.sub(p, syncPanic));
  panic.addEventListener('click', () => {
    if (all.every(isOn)) {
      const back = mutedByMe.length ? mutedByMe : all;
      for (const p of back) scope.client.set(p, 'Off');
      mutedByMe = [];
      toast('Outputs unmuted.');
    } else {
      mutedByMe = all.filter((p) => !isOn(p));
      for (const p of all) scope.client.set(p, 'On');
      toast('All outputs muted.');
    }
    syncPanic();
  });
  return h('div', { class: 'rail', role: 'group', 'aria-label': 'Levels and output mutes' },
    // Outputs on the left, inputs and MUTE on the right, so MUTE is under the right thumb.
    h('div', { class: 'rail-group' }, h('span', { class: 'rail-title' }, 'Out'), h('div', { class: 'mt-row' }, outs)),
    h('div', { class: 'rail-group' }, h('span', { class: 'rail-title' }, 'In'), h('div', { class: 'mt-row' }, ins), panic));
}

/**
 * Copy to the clipboard. navigator.clipboard only exists on https or localhost, so on an iPad using the
 * bridge over plain http it falls back to the older select-and-copy route.
 */
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(() => toast('Log copied.'), () => fallback()); return; }
  fallback();
  function fallback() {
    const ta = h('textarea', { readonly: true, style: { position: 'fixed', top: '0', left: '0', opacity: '0' } });
    ta.value = text; document.body.append(ta);
    ta.focus(); ta.setSelectionRange(0, text.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    toast(ok ? 'Log copied.' : 'Copy failed: select the log text and copy it by hand.');
  }
}

// ---------- Presets ----------
export function presetsView(scope, { currentPath, modifiedPath }) {
  const p = MODULES.presets;
  const list = h('ol', { class: 'presets' });
  const names = new Array(p.count).fill('…');
  let current = null; let modified = false;
  let order = null; // while arranging: order[s - 1] = old slot shown in slot s
  let running = false;
  for (let i = 1; i <= p.count; i++) {
    // Fetch names with a one-shot get (75 subscriptions would be wasteful).
    const path = p.name(i);
    if (scope.client.values.has(path)) names[i - 1] = scope.client.values.get(path) || '(empty)';
    scope.client.get(path);
  }
  scope.on(scope.client, 'value', (e) => {
    const m = e.detail.path.match(/\\Name_(\d+)$/);
    if (!m || !e.detail.path.startsWith(p.name(1).replace(/Name_1$/, ''))) return;
    names[m[1] - 1] = e.detail.value || '(empty)';
    if (!running) render();
  });

  const status = h('p', { class: 'hint' });
  const arrangeBtn = h('button', { class: 'btn ghost small', type: 'button', onclick: () => startArrange() }, 'Reorder');
  const bar = h('div', { class: 'pr-bar', hidden: true });

  function render() {
    const rows = [];
    for (let s = 1; s <= p.count; s++) {
      const src = order ? order[s - 1] : s;
      const moved = order && src !== s;
      const nm = names[src - 1];
      const row = h('li', { class: `pr-row${!order && String(s) === String(current) ? ' current' : ''}${moved ? ' moved' : ''}`, 'data-slot': s },
        order ? h('span', { class: 'pr-grip', tabindex: '0', role: 'button', 'aria-label': `Move ${nm}. Drag, or use the arrow keys.`, title: 'Drag to move' }, '⠿') : null,
        h('span', { class: 'pr-num' }, String(s)),
        h('span', { class: 'pr-name' }, nm, moved ? h('small', { class: 'pr-from' }, ` from ${src}`) : null),
        order ? null : h('button', { class: 'btn small', type: 'button', onclick: () => recall(s, nm) }, 'Recall'),
        order ? null : h('button', { class: 'btn ghost small', type: 'button', onclick: () => store(s, nm) }, 'Store here'));
      rows.push(row);
    }
    list.replaceChildren(...rows);
    list.classList.toggle('arranging', !!order);
    if (order) renderBar();
  }

  // ----- arranging -----
  function startArrange() {
    order = names.map((_, i) => i + 1);
    arrangeBtn.hidden = true; bar.hidden = false;
    render();
  }
  function stopArrange() { order = null; arrangeBtn.hidden = false; bar.hidden = true; render(); }
  function move(from, to) {
    to = Math.max(1, Math.min(p.count, to));
    if (from === to) return;
    const [v] = order.splice(from - 1, 1);
    order.splice(to - 1, 0, v);
    render();
  }
  function renderBar() {
    const moved = order.filter((v, i) => v !== i + 1).length;
    const scratch = pickScratch(order, names);
    const steps = moved && scratch ? planReorder(order, names, scratch) : [];
    bar.replaceChildren(
      h('span', { class: 'hint' }, moved
        ? `${moved} slot${moved > 1 ? 's' : ''} change. Writing this takes ${steps.length} recall-and-store steps and overwrites slot ${scratch} (“${names[scratch - 1]}”) as scratch space.`
        : 'Drag presets into the order you want.'),
      h('span', { class: 'pr-actions' },
        h('button', { class: 'btn ghost small', type: 'button', onclick: stopArrange }, 'Cancel'),
        h('button', { class: 'btn primary small', type: 'button', disabled: !steps.length, onclick: () => apply(steps, scratch) }, 'Write order')));
  }
  async function apply(steps, scratch) {
    if (!confirm(`Write the new order to the PA2?\n\nEach step recalls a preset, so the sound changes ${steps.length} times while it runs. Don’t do this during a show.\n\nSlot ${scratch} “${names[scratch - 1]}” is overwritten.${modified ? '\n\nThe unit has unsaved changes. They are lost.' : ''}`)) return;
    const before = current; const newOrder = order.slice();
    running = true;
    let stop = false;
    const prog = h('span', { class: 'hint' });
    bar.replaceChildren(prog, h('button', { class: 'btn ghost small', type: 'button', onclick: () => { stop = true; } }, 'Stop'));
    const res = await runReorder(scope.client, steps, {
      isCancelled: () => stop,
      onStep: (i, st) => { prog.textContent = `Step ${i + 1} of ${steps.length}: preset ${st.from} → slot ${st.to}…`; },
    });
    running = false;
    // Bring back what was playing, now at its new slot.
    const back = before ? newOrder.indexOf(before) + 1 : 0;
    if (res.ok && back) scope.client.trigger(p.recall, String(back));
    for (let i = 1; i <= p.count; i++) scope.client.get(p.name(i));
    stopArrange();
    if (res.ok) toast(`Presets reordered.${back ? ` Preset ${back} is loaded.` : ''}`);
    else status.textContent = `Reorder stopped after ${res.done} of ${steps.length} steps: ${res.error} Check the list below; slot ${scratch} may hold a parked preset.`;
  }

  // Drag with a pointer (mouse or touch), or the arrow keys on a focused grip.
  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.pr-grip');
    if (!grip || !order) return;
    e.preventDefault();
    let from = +grip.closest('.pr-row').dataset.slot;
    list.querySelector(`[data-slot="${from}"]`)?.classList.add('dragging');
    const onMove = (ev) => {
      // Scroll the page when dragging near the top or bottom edge, so far slots can be reached.
      if (ev.clientY < 70) window.scrollBy(0, -24); else if (ev.clientY > window.innerHeight - 70) window.scrollBy(0, 24);
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.pr-row');
      if (!over || !list.contains(over)) return;
      const to = +over.dataset.slot;
      if (to === from) return;
      move(from, to); from = to;
      list.querySelector(`[data-slot="${from}"]`)?.classList.add('dragging');
    };
    const onUp = () => { document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp); list.querySelector('.dragging')?.classList.remove('dragging'); };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });
  list.addEventListener('keydown', (e) => {
    const grip = e.target.closest('.pr-grip');
    if (!grip || !order || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const from = +grip.closest('.pr-row').dataset.slot;
    const to = from + (e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1);
    move(from, to);
    list.querySelector(`[data-slot="${Math.max(1, Math.min(p.count, to))}"] .pr-grip`)?.focus();
  });

  scope.sub(currentPath, (v) => { current = parseInt(v, 10); if (!running) render(); });
  scope.sub(modifiedPath, (v) => { modified = isPresetModified(v); status.textContent = modified ? 'The current settings differ from the stored preset.' : ''; });
  function recall(i, n) { if (confirm(`Recall preset ${i} “${n}”? Unsaved changes on the unit are lost.`)) scope.client.set(p.recall, String(i)); }
  function store(i, n) {
    const nm = prompt(`Store the current settings in slot ${i}, replacing “${n}”. Name:`, n && n !== '(empty)' ? n : '');
    if (nm == null) return;
    scope.client.set(p.name(i), nm.slice(0, 16));
    scope.client.set(p.store, String(i));
  }
  render();
  return panel('Presets', [arrangeBtn], status, bar, list);
}

// ---------- Device settings ----------
export function deviceView(scope, { host }) {
  const name = h('input', { type: 'text', maxlength: '16', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Device name' });
  const note = h('p', { class: 'hint' });
  let sent = null;
  scope.sub(DEVICE.deviceName, (v) => {
    if (document.activeElement !== name) name.value = v;
    if (sent != null && v !== sent) note.textContent = `The PA2 kept “${v}”, not “${sent}”.`;
  });
  const save = () => {
    const v = name.value.trim().slice(0, 16);
    if (!v) { name.value = scope.client.values.get(DEVICE.deviceName) || ''; return; }
    sent = v; note.textContent = '';
    scope.client.set(DEVICE.deviceName, v);
    toast('Name sent to the PA2.');
  };
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); name.blur(); } });

  const info = h('dl', { class: 'kv' });
  const row = (label, path, fallback = '') => {
    const dd = h('dd', {}, fallback || '…');
    info.append(h('dt', {}, label), dd);
    if (path) { scope.sub(path, (v) => { dd.textContent = v || fallback || '—'; }); scope.client.get(path); }
  };
  row('Address', null, host || '—');
  row('Model', DEVICE.model);
  row('Firmware', DEVICE.version);
  row('Hardware', DEVICE.hwVersion);
  row('Output setup', DEVICE.outputFormat);

  // Everything the unit lists under its node settings, read-only, to find settings the app doesn't cover yet.
  const all = h('dl', { class: 'kv raw' });
  const listBtn = h('button', { class: 'btn ghost small', type: 'button', onclick: () => {
    all.replaceChildren(); listBtn.disabled = true;
    const roots = ['\\\\Node\\SV', '\\\\Node\\Settings\\SV'];
    let left = roots.length;
    const done = () => { if (--left <= 0) { scope.client.removeEventListener('list', onList); listBtn.disabled = false; if (!all.children.length) all.append(h('dd', {}, 'The PA2 listed nothing.')); } };
    const onList = (e) => {
      if (!roots.includes(e.detail.path)) return;
      for (const [k, v] of Object.entries(e.detail.items)) all.append(h('dt', {}, `${e.detail.path.replace(/^\\\\/, '')}\\${k}`), h('dd', {}, v));
      done();
    };
    scope.on(scope.client, 'list', onList);
    for (const r of roots) scope.client.ls(r);
    setTimeout(() => { if (left > 0) { left = 0; done(); } }, 3000);
  } }, 'List all unit settings');

  return panel('Device', null,
    h('div', { class: 'row dev-name-row' }, h('label', {}, 'Name'), name, h('button', { class: 'btn small', type: 'button', onclick: save }, 'Save')),
    note, info,
    h('div', { class: 'row' }, listBtn, h('span', { class: 'hint' }, 'Read-only dump of the unit’s own settings, as it reports them.')),
    all);
}

// ---------- Session log / console ----------
const logTime = (t) => { const d = new Date(t); return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`; };
export const logText = (e) => `${logTime(e.t)} ${e.dir} ${e.line}`;
export function logView(scope) {
  const { client } = scope;
  const pre = h('pre', { class: 'log', 'aria-live': 'off' });
  const line = (e) => h('span', { class: `lg lg-${e.dir === '<' ? 'in' : e.dir === '>' ? 'out' : 'info'}${e.kind ? ` lg-${e.kind}` : ''}` }, `${logText(e)}\n`);
  let follow = true;
  pre.addEventListener('scroll', () => { follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30; });
  const fill = () => { pre.replaceChildren(...client.log.map(line)); pre.scrollTop = pre.scrollHeight; };
  scope.on(client, 'trace', (e) => {
    pre.append(line(e.detail));
    if (pre.childNodes.length > client.log.length + 200) fill();
    if (follow) pre.scrollTop = pre.scrollHeight;
  });
  const stats = h('span', { class: 'hint log-stats' });
  const showStats = () => {
    const s = client.logStats;
    const ago = s.keepLast ? `, last answer ${Math.round((Date.now() - s.keepLast) / 1000)} s ago` : '';
    stats.textContent = `Keepalive (DeviceName every 5 s): ${s.keep} lines${ago} · meter lines: ${s.meter}`;
  };
  const timer = setInterval(showStats, 1000); scope.add(() => clearInterval(timer)); showStats();
  const check = (label, key) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: client[key], onchange: (e) => { client[key] = e.target.checked; } }), ` ${label}`);
  const input = h('input', { type: 'text', placeholder: 'get "\\\\Preset\\Compressor\\SV\\Threshold"', 'aria-label': 'Raw command', spellcheck: 'false', autocapitalize: 'off' });
  const send = () => { if (input.value.trim()) { client.raw(input.value.trim()); input.value = ''; } };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  fill();
  return panel('Session log', [
    h('button', { class: 'btn ghost small', type: 'button', onclick: () => copyText(client.log.map(logText).join('\n')) }, 'Copy log'),
    h('button', { class: 'btn ghost small', type: 'button', onclick: () => { client.log.length = 0; fill(); } }, 'Clear')],
    h('div', { class: 'row log-filters' }, check('Show keepalive', 'logKeepalive'), check('Show meters', 'logMeters'), stats),
    pre, h('div', { class: 'row console' }, input, h('button', { class: 'btn', type: 'button', onclick: send }, 'Send')),
    h('p', { class: 'hint' }, 'Every line to (>) and from (<) the unit since this page loaded, up to the last 5000. Highlighted lines are changes the unit pushed by itself: AFS placing a notch, the front panel, or another app. Keepalive and meter lines are counted, and only kept while shown. Raw commands go straight to the unit.'));
}

export { BANDS };
export const fmt = formatForDevice;
