// Editor views, one per processing block.
import { MODULES, BANDS, GEQ_BANDS, DEVICE, isPresetModified } from '../catalog.js';
import { parseNumber, formatForDevice, formatDisplay } from '../codec.js';
import { h, fader, toggle, choice, actionButton, meterBar, toast, Scope } from './widgets.js';
import { peqGraph, xoverGraph, rtaGraph, geqDraw, afsGraph, bandColor } from './graphs.js';
import { xoverSafety } from '../safety.js';
import { isUsed, isFixedSlot, planAdd, planRemove, planSetFixed, octavesOfQ } from '../afs-plan.js';
import { planReorder, pickScratch, runReorder } from '../preset-order.js';
import { CONTOURS, GEQ_FLOOR, GEQ_CEIL, SAFE_BOOST, contourGains, contourUnits, unitToDb, dbToUnit, QUICK_CURVES, quickGains } from '../contours.js';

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
  // Contour layer in dB at the current sliders, hand edits included (they're positions on its scale).
  const contourLayer = () => {
    const u = contourUnits(st.id, st.invert); if (!u) return null;
    return u.map((v, i) => unitToDb(st.overrides.has(i) ? st.overrides.get(i) : v, opts()));
  };
  // How far the contour layer can go on top of the quick curve without leaving −12 … top.
  const fit = (q, c) => c.reduce((s, v, i) => {
    if (v > 0 && q[i] + v > boostTop()) return Math.min(s, Math.max(0, (boostTop() - q[i]) / v));
    if (v < 0 && q[i] + v < GEQ_FLOOR) return Math.min(s, Math.max(0, (GEQ_FLOOR - q[i]) / v));
    return s;
  }, 1);
  const targets = () => {
    if (!on()) return null;
    const q = quick(); const c = contourLayer();
    if (c) { const k = fit(q, c); return q.map((v, i) => round(v + k * c[i])); }
    // Quick curve only: hand edits are plain dB values.
    return q.map((v, i) => Math.max(GEQ_FLOOR, Math.min(boostTop(), st.overrides.has(i) ? st.overrides.get(i) : v)));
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
    st.overrides.set(i, cOn() ? dbToUnit(db - quick()[i], opts()) : db);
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
    note.textContent = cOn()
      ? `${c.note}${st.invert ? ', inverted (loudness compensation)' : ''}. Runs from ${GEQ_FLOOR} to +${boostTop()} dB at 100% wet${/^iso/.test(st.id) ? '; above 12.5 kHz estimated' : ''}.`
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
    const faders = g.bands.map((b, i) => fader(scope, b, { vertical: true, compact: true, guard, label: GEQ_BANDS[i].replace(' Hz', '').replace(' kHz', 'k') }));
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
      // Drawing surface and faders share one scroll area, so each column lines up with its fader.
      h('div', { class: 'geq-scroll' },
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
    h('p', { class: 'hint' }, `Draw across the curve to shape several bands in one stroke. Use the faders for single bands: drag, or focus one and use the arrow keys (Shift for bigger steps). Double-click returns a band to 0 dB. A contour sets every band: the dashed line is the full contour, the solid line is it at the current dry/wet mix, and Offset squashes it towards the top or bottom without clipping. Bands you change by hand are ringed and listed under "Changed by hand"; tap one to put it back on the contour. Dry/wet and offset scale them along with the contour; picking another contour clears them. Off leaves the bands as they are. Boosts stop at +${SAFE_BOOST} dB until you unlock the boost limit.`));
}

// ---------- Parametric EQ (AutoEQ and output PEQs share this) ----------
function peqEditor(scope, bands, enabledPath) {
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
  return [graph, h('div', { class: 'band-tabs', role: 'tablist', 'aria-label': 'EQ band' }, h('span', { class: 'field-label' }, 'Band'), tabs), detail];
}

export function autoEqView(scope) {
  const m = MODULES.autoeq;
  return panel('AutoEQ', [toggle(scope, m.enable)],
    choice(scope, m.mode, { label: 'Response', labels: { AutoEQ: 'AutoEQ curve' } }),
    ...peqEditor(scope, m.bands, m.enable.path),
    h('p', { class: 'hint' }, 'Run the AutoEQ measurement from the PA2 front panel or wizard. Editing a band switches the response to Manual.'));
}

export function outputView(scope, band, section) {
  const o = MODULES.outputs[band];
  const tabs = h('div', { class: 'seg', role: 'tablist' },
    ['peq', 'lim', 'delay'].map((s) => h('a', { href: `#/out/${band}/${s}`, role: 'tab', 'aria-selected': String(s === section) }, { peq: 'PEQ', lim: 'Limiter', delay: 'Alignment delay' }[s])));
  let body;
  if (section === 'lim') {
    body = [h('div', { class: 'controls' }, fader(scope, o.lim.threshold), fader(scope, o.lim.overeasy))];
  } else if (section === 'delay') {
    body = [h('div', { class: 'controls' }, fader(scope, o.delay.amount)),
      h('p', { class: 'hint', id: 'dist' }, '')];
    const dist = body[1];
    scope.sub(o.delay.amount.path, (v) => { const ms = parseNumber(v, 'ms'); dist.textContent = Number.isFinite(ms) ? `≈ ${(ms * 0.343).toFixed(2)} m / ${(ms * 1.125).toFixed(2)} ft of path length at 20 °C` : ''; });
  } else {
    body = [...peqEditor(scope, o.peq.bands, o.peq.enable.path),
      h('div', { class: 'row' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => scope.client.set(o.peq.flatten.path, 'Flat') }, 'Flatten'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => scope.client.set(o.peq.flatten.path, 'Restore') }, 'Restore'))];
  }
  const en = { peq: o.peq.enable, lim: o.lim.enable, delay: o.delay.enable }[section];
  return panel(`${band} outputs`, [toggle(scope, en)], tabs, ...body);
}

// ---------- AFS ----------
// Graph-first, like the crossover: the 12 notch filters are handles on the graph. Drag to move
// frequency and depth, drag the Q handle for width, double-tap to add. Chips below list the notches in
// use (by frequency); the panel under them tunes the selected one exactly and switches it between
// fixed and live. Fixed/live is decided by slot (the highest-numbered MaxFixedFilters are fixed), so
// afs-plan.js works out which slot a notch goes to. Hand-placed notches are app-side writes to the
// Band_N SVs; whether the PA2 keeps them is checked by reading them back.
const AFS_SEL_KEY = 'pa2.afssel';
let afsGainUnit = false; let afsGainProbed = false;
// Set once the PA2 has refused a hand-written depth in both formats (PA2 firmware 1.2.0.1 does: AFS
// depths are set only by its own feedback detection). Remembered on this device; "Try again" clears it.
const AFS_DEPTH_KEY = 'pa2.afsdepth';
let afsDepthRefused = false;
try { afsDepthRefused = localStorage.getItem(AFS_DEPTH_KEY) === 'refused'; } catch { /* default */ }
const AFS_NEW = { gain: -9, q: 20 }; // a typical narrow feedback notch: about 1/14 octave
export function afsView(scope) {
  const { client } = scope;
  const m = MODULES.afs;
  const st = m.filters.map(() => ({ freq: NaN, gain: NaN, q: NaN }));
  let fixed = 0; let sel = -1;
  try { sel = parseInt(sessionStorage.getItem(AFS_SEL_KEY), 10); } catch { /* none */ }
  if (!(sel >= 0 && sel < 12)) sel = -1;
  const isFixed = (i) => isFixedSlot(i, fixed);

  // Depth format: plain numbers ("-6.5") like every other gain, unless the PA2 turned that down and
  // took "-6.5dB" instead (found by the probe in verify, remembered for the session).
  const gainText = (g) => (afsGainUnit ? `${g.toFixed(1)}dB` : formatForDevice(g, 'db'));
  const writeGain = (slot, g) => { sentGain[slot] = g; st[slot].gain = g; client.set(m.filters[slot].gain.path, gainText(g)); };
  const writeSlot = (w) => {
    const f = m.filters[w.slot];
    if (w.freq != null) { st[w.slot].freq = w.freq; client.set(f.freq.path, formatForDevice(w.freq, 'hz')); }
    if (w.q != null) { st[w.slot].q = w.q; client.set(f.q.path, formatForDevice(w.q, 'q')); }
    writeGain(w.slot, w.gain);
  };
  const sentGain = [];
  let afsOn = null;
  const note = h('p', { class: 'hint warn afs-note', hidden: true });
  // After a hand-placed notch is written, check that the PA2 kept its depth (every write is read
  // back). Unused filters read "-" on the PA2; if the depth comes back "-", try once more with a dB
  // suffix, then say what happened in a note that stays on the page.
  const kept = (slot) => Number.isFinite(st[slot].gain) && Math.abs(st[slot].gain - sentGain[slot]) <= 0.6;
  const vt = [];
  const verify = (slot) => { clearTimeout(vt[slot]); vt[slot] = setTimeout(() => {
    if (!scope.alive || kept(slot) || sentGain[slot] === 0) { if (scope.alive && kept(slot)) note.hidden = true; return; }
    const want = sentGain[slot];
    if (!afsGainUnit && !afsGainProbed) {
      afsGainProbed = true; afsGainUnit = true;
      writeGain(slot, want);
      setTimeout(() => {
        if (!scope.alive) return;
        if (kept(slot)) { note.hidden = true; toast('The PA2 takes AFS depth with a dB unit; using that from now on.'); return; }
        afsGainUnit = false; refused(slot);
      }, 1800);
      return;
    }
    refused(slot);
  }, 1800); };
  const refused = (slot) => {
    if (afsOn === false) {
      note.hidden = false;
      note.replaceChildren(`The PA2 kept filter ${slot + 1}'s frequency and Q but not its depth, so the notch isn't active. AFS is off: switch it on and try again.`);
      return;
    }
    afsDepthRefused = true;
    try { localStorage.setItem(AFS_DEPTH_KEY, 'refused'); } catch { /* ignore */ }
    showRefused();
    renderPanel(); refresh();
  };
  // The PA2 won't take hand-set depths: say so once, on the page, and offer only what works (moving
  // and re-Q'ing the notches AFS found).
  const showRefused = () => {
    note.hidden = !afsDepthRefused;
    addBar.hidden = afsDepthRefused;
    if (!afsDepthRefused) return;
    note.replaceChildren(
      'This PA2 sets AFS notch depths only by itself (it reads a hand-written depth back as "-"), so notches can’t be added here. You can still drag the notches AFS found to another frequency and change their Q. For your own cut on a resonance, use a bell band in AutoEQ or an output PEQ (Q up to 16). ',
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => {
        afsDepthRefused = false; afsGainProbed = false;
        try { localStorage.removeItem(AFS_DEPTH_KEY); } catch { /* ignore */ }
        showRefused(); renderPanel(); refresh();
      } }, 'Try again'));
  };
  const apply = (plan, okText) => {
    if (!plan.ok) { toast(plan.reason, 'warn'); return false; }
    if (plan.fixedCount !== fixed) { client.set(m.fixed.path, String(plan.fixedCount)); fixed = plan.fixedCount; }
    plan.writes.forEach(writeSlot);
    if (plan.dropped != null) toast(`Live filter ${plan.dropped + 1} was replaced: no live slot was free. AFS will find that feedback again if it returns.`);
    if (plan.slot != null) select(plan.slot);
    if (okText) toast(okText);
    refresh();
    return true;
  };
  const add = (freq, gain, asFixed) => {
    const plan = planAdd(st, fixed, { freq, gain, q: AFS_NEW.q, fixed: asFixed });
    if (apply(plan)) verify(plan.slot);
  };

  const graph = afsGraph(scope, {
    state: () => st,
    isFixed,
    selected: () => sel,
    onSelect: (i) => select(i),
    onMove: (i, freq, gain) => {
      const f = m.filters[i];
      if (freq !== st[i].freq) { st[i].freq = freq; client.set(f.freq.path, formatForDevice(freq, 'hz')); }
      if (!afsDepthRefused && gain !== st[i].gain) { writeGain(i, gain); verify(i); }
      refresh();
    },
    onQ: (i, q) => { if (q !== st[i].q) { st[i].q = q; client.set(m.filters[i].q.path, formatForDevice(q, 'q')); refresh(); } },
    onAdd: (freq, gain) => { if (!afsDepthRefused) add(freq, gain, addFixed); },
    canAdd: () => !afsDepthRefused,
  });

  // Add: new notches go in as fixed or live (the toggle also sets what a double-tap adds), at the
  // RTA's loudest band when a mic is connected, else at 1 kHz.
  let addFixed = true;
  try { addFixed = localStorage.getItem('pa2.afsaddfixed') !== '0'; } catch { /* default */ }
  const addKind = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'New notches are' },
    ...[['Fixed', true], ['Live', false]].map(([t, v]) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(addFixed === v),
      onclick: (e) => {
        addFixed = v;
        try { localStorage.setItem('pa2.afsaddfixed', v ? '1' : '0'); } catch { /* ignore */ }
        [...e.currentTarget.parentNode.children].forEach((b) => b.setAttribute('aria-checked', String(b === e.currentTarget)));
      },
    }, t)));
  const addBar = h('span', { class: 'afs-addbar' });
  const addBtn = h('button', {
    class: 'btn', type: 'button', title: 'Add a notch at the RTA peak (or 1 kHz without a mic). Double-tap the graph to add one at a spot.',
    onclick: () => add(graph.rtaPeak() || 1000, AFS_NEW.gain, addFixed),
  }, '+ Add notch');
  addBar.append(addBtn, addKind);

  const chipsEl = h('div', { class: 'afs-chips', role: 'tablist', 'aria-label': 'AFS notches' });
  const panelEl = h('div', { class: 'xo-panel afs-panel' });
  const countEl = h('span', { class: 'afs-count' });
  let panelScope = null;
  scope.add(() => { panelScope?.dispose(); scope.alive = false; });
  scope.alive = true;

  function refresh() {
    const used = st.map((_, i) => i).filter((i) => isUsed(st[i])).sort((a, b) => st[a].freq - st[b].freq);
    const nFixed = used.filter(isFixed).length;
    countEl.textContent = `${used.length} of 12 in use · ${nFixed} fixed, ${used.length - nFixed} live · slots ${fixed ? `${13 - fixed}–12 fixed` : 'all live'}`;
    chipsEl.replaceChildren(...used.map((i) => h('button', {
      type: 'button', role: 'tab', class: `afs-chip ${isFixed(i) ? 'fixed' : 'live'}`, 'aria-selected': String(i === sel),
      style: { '--band': bandColor(i) }, onclick: () => select(i),
      title: `Filter ${i + 1}, ${isFixed(i) ? 'fixed' : 'live'}`,
    }, h('span', { class: 'chip-n' }, String(i + 1)),
    h('span', { class: 'chip-sum' }, `${formatDisplay(st[i].freq, 'hz').replace(' Hz', '').replace(' kHz', 'k')} · ${st[i].gain.toFixed(1)}`),
    h('span', { class: 'chip-kind' }, isFixed(i) ? 'F' : 'L'))));
    if (sel >= 0 && !isUsed(st[sel])) sel = -1;
    if (panelEl.key !== panelKey()) renderPanel();
    graph.redraw();
  }
  function select(i) {
    sel = i;
    try { sessionStorage.setItem(AFS_SEL_KEY, String(i)); } catch { /* ignore */ }
    renderPanel(); refresh();
  }
  const depthText = (i) => {
    const el = h('output', { class: 'afs-depth' });
    panelScope.sub(m.filters[i].gain.path, (v) => { el.textContent = formatDisplay(parseNumber(v, 'db'), 'db'); });
    return el;
  };
  const panelKey = () => (sel < 0 || !isUsed(st[sel]) ? 'none' : `${sel}:${isFixed(sel)}`);
  function renderPanel() {
    panelScope?.dispose();
    panelScope = new Scope(client);
    const i = sel;
    panelEl.key = panelKey();
    if (i < 0 || !isUsed(st[i])) {
      panelEl.style.removeProperty('--band');
      panelEl.replaceChildren(h('p', { class: 'hint' }, 'Select a notch on the graph or below to tune it.'));
      return;
    }
    const f = m.filters[i]; const fx = isFixed(i);
    panelEl.style.setProperty('--band', bandColor(i));
    const kind = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Fixed or live' },
      ...[['Fixed', true], ['Live', false]].map(([t, v]) => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(fx === v),
        onclick: () => {
          if (fx === v) return;
          const plan = planSetFixed(st, fixed, i, v);
          apply(plan, plan.ok && plan.slot !== i ? `Now ${v ? 'fixed' : 'live'}: moved to filter ${plan.slot + 1}.` : `Filter ${i + 1} is now ${v ? 'fixed' : 'live'}.`);
        },
      }, t)));
    const bw = h('span', { class: 'hint afs-bw' });
    panelScope.sub(f.q.path, (v) => { const q = parseFloat(v); bw.textContent = Number.isFinite(q) ? `≈ 1/${Math.max(1, Math.round(1 / octavesOfQ(q)))} octave` : ''; });
    const row = (name, el, tools) => h('div', { class: 'xo-row' }, h('span', { class: 'xo-row-label' }, name), el, h('div', { class: 'xo-tools' }, tools));
    panelEl.replaceChildren(
      // Fixed/live switches and Remove write depths, which a refusing PA2 won't take.
      h('div', { class: 'afs-panel-head' }, h('span', { class: 'chip-n' }, afsDepthRefused ? `Filter ${i + 1} · ${fx ? 'fixed' : 'live'}` : `Filter ${i + 1}`),
        afsDepthRefused ? null : kind,
        afsDepthRefused ? null : h('button', { class: 'btn ghost small', type: 'button', onclick: () => apply(planRemove(i)) }, 'Remove')),
      row('Frequency', fader(panelScope, f.freq, { compact: true })),
      afsDepthRefused ? row('Depth', depthText(i), h('span', { class: 'hint afs-bw' }, 'set by AFS'))
        : row('Depth', fader(panelScope, f.gain, { compact: true, sender: (v) => { writeGain(i, v); verify(i); } })),
      row('Q', fader(panelScope, f.q, { compact: true }), bw),
      ...(fx ? [] : [h('p', { class: 'hint' }, 'Live: AFS may move or reuse this filter when it finds new feedback, and lifts it after the lift time when Live Lift is on.')]));
  }

  m.filters.forEach((f, i) => {
    scope.sub(f.freq.path, (v) => { st[i].freq = parseNumber(v, 'hz'); refresh(); });
    scope.sub(f.gain.path, (v) => { st[i].gain = parseNumber(v, 'db'); refresh(); });
    scope.sub(f.q.path, (v) => { st[i].q = parseFloat(v); refresh(); });
  });
  scope.sub(m.enable.path, (v) => { afsOn = /^on$/i.test(v); });
  showRefused();
  scope.sub(m.fixed.path, (v) => { fixed = Math.max(0, Math.min(12, parseInt(v, 10) || 0)); refresh(); });
  renderPanel();

  return h('section', { class: 'editor afs' },
    h('header', { class: 'ed-head' }, h('h2', {}, 'Feedback suppression'), h('div', { class: 'ed-tools' }, toggle(scope, m.enable))),
    h('div', { class: 'xo-sticky' }, graph,
      h('div', { class: 'afs-addbar' }, addBar, countEl),
      note,
      chipsEl),
    panelEl,
    h('div', { class: 'controls' },
      choice(scope, m.mode), choice(scope, m.content),
      fader(scope, m.fixed), fader(scope, m.liftTime, { label: 'Lift after' })),
    h('div', { class: 'row' }, actionButton(scope, m.clearLive), actionButton(scope, m.clearAll, { confirmText: 'Clear all AFS filters, including fixed ones?' }), toggle(scope, m.liftEnable)),
    h('p', { class: 'hint' }, 'Filled handles are fixed notches: they stay put. Rings with dashed curves are live: AFS places and moves them during the show. Double-tap the graph to add a notch there (fixed or live, as set next to Add), drag it onto the peak, and drag the Q handle right to make it narrower. Turning a notch fixed may raise the number of fixed filters. The PA2’s AFS wizard can still place fixed filters by ring-out.'));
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
  ['High', 'Mid', 'Low'].forEach((b, bi) => {
    if (!cfg.outputs.includes(b)) return;
    const o = MODULES.outputs[b];
    [0, 1].forEach((lr) => {
      const p = MODULES.meters.outputs[bi * 2 + lr];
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
export function logView(scope) {
  const pre = h('pre', { class: 'log', 'aria-live': 'off' }, scope.client.log.join('\n'));
  scope.on(scope.client, 'trace', (e) => {
    pre.append(`\n${e.detail}`);
    if (pre.childNodes.length > 600) pre.textContent = scope.client.log.join('\n');
    pre.scrollTop = pre.scrollHeight;
  });
  const input = h('input', { type: 'text', placeholder: 'get "\\\\Preset\\Compressor\\SV\\Threshold"', 'aria-label': 'Raw command', spellcheck: 'false', autocapitalize: 'off' });
  const send = () => { if (input.value.trim()) { scope.client.raw(input.value.trim()); input.value = ''; } };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  return panel('Session log', [h('button', { class: 'btn ghost small', type: 'button', onclick: () => copyText(scope.client.log.join('\n')) }, 'Copy log')],
    pre, h('div', { class: 'row console' }, input, h('button', { class: 'btn', type: 'button', onclick: send }, 'Send')),
    h('p', { class: 'hint' }, 'Raw commands go straight to the unit. Meter traffic is hidden from this log.'));
}

export { BANDS };
export const fmt = formatForDevice;
