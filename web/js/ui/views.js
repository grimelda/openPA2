// Editor views, one per processing block.
import { MODULES, BANDS, GEQ_BANDS } from '../catalog.js';
import { parseNumber, formatForDevice } from '../codec.js';
import { h, fader, toggle, choice, actionButton, meterBar, toast } from './widgets.js';
import { peqGraph, crossoverGraph, rtaGraph, geqDraw } from './graphs.js';
import { xoverSafety } from '../safety.js';

const panel = (title, toggles, ...body) => h('section', { class: 'editor' },
  h('header', { class: 'ed-head' }, h('h2', {}, title), h('div', { class: 'ed-tools' }, toggles)),
  ...body);

// ---------- Graphic EQ ----------
export function geqView(scope, cfg) {
  const make = (g, name) => {
    const faders = g.bands.map((b, i) => fader(scope, b, { vertical: true, compact: true, label: GEQ_BANDS[i].replace(' Hz', '').replace(' kHz', 'k') }));
    return h('div', { class: 'geq-block' },
      h('div', { class: 'row wrap' }, name ? h('h3', {}, name) : null, toggle(scope, g.enable), choice(scope, g.curve, { labels: { PerformanceVenue: 'Venue', MyBand: 'My band' }, select: true })),
      // Drawing surface and faders share one scroll area, so each column lines up with its fader.
      h('div', { class: 'geq-scroll' },
        geqDraw(scope, g.bands),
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
    h('p', { class: 'hint' }, 'Draw across the curve to shape several bands in one stroke. Use the faders for single bands: drag, or focus one and use the arrow keys (Shift for bigger steps). Double-click returns a band to 0 dB.'));
}

// ---------- Parametric EQ (AutoEQ and output PEQs share this) ----------
function peqEditor(scope, bands, enabledPath) {
  let sel = 0;
  const detail = h('div', { class: 'peq-band' });
  const tabs = bands.map((b, i) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(i === 0), onclick: () => pick(i) }, String(i + 1)));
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
export function afsView(scope) {
  const m = MODULES.afs;
  return panel('Advanced Feedback Suppression', [toggle(scope, m.enable)],
    h('div', { class: 'controls' },
      choice(scope, m.mode), choice(scope, m.content),
      fader(scope, m.fixed), toggle(scope, m.liftEnable), fader(scope, m.liftTime)),
    h('div', { class: 'row' }, actionButton(scope, m.clearLive), actionButton(scope, m.clearAll, { confirmText: 'Clear all AFS filters, including fixed ones?' })),
    h('p', { class: 'hint' }, 'Fixed filters are set during ring-out; live filters follow the show and are lifted after the lift time.'));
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
// This is where drivers get damaged, so every control goes through xoverSafety (see safety.js):
// locked until unlocked, protective frequency floors, gain ceilings, ramped increases, revert and panic mute.
//
// Bands are shown low → high. By default the shared crossover points are linked: one frequency and
// one filter type per split (Low/Mid, Mid/High) set both the lower band's low-pass and the upper band's
// high-pass. "Set each filter separately" shows every filter on its own, as the PA2 stores them.
const LINK_KEY = (client) => `pa2.xolink.${client.host || 'unit'}`;

export function xoverView(scope, cfg) {
  const { client } = scope;
  const safe = xoverSafety(scope, cfg);
  let linked = true;
  try { linked = localStorage.getItem(LINK_KEY(client)) !== 'false'; } catch { /* default */ }
  const order = ['Low', 'Mid', 'High'].filter((b) => cfg.outputs.includes(b));
  const bands = order.map((name) => ({ name, x: MODULES.xover.band(cfg.xoBand(name)) }));
  const label = (b) => (cfg.monoSub && b === 'Low' ? 'Low (mono sub)' : b);

  // Response graph, fed by every filter of every band.
  const graph = crossoverGraph();
  const state = bands.map((b) => ({ name: b.name }));
  const redraw = () => requestAnimationFrame(() => graph.update(state));
  bands.forEach((b, i) => {
    for (const [k, p] of Object.entries(b.x)) {
      scope.sub(p.path, (v) => {
        const s = state[i];
        if (k === 'hpFreq' || k === 'lpFreq') s[k] = /^out$/i.test(v) ? NaN : parseNumber(v, 'hz');
        else if (k === 'gain') s.gain = parseNumber(v, 'db');
        else s[k] = v;
        redraw();
      });
    }
  });
  const ro = new ResizeObserver(redraw); ro.observe(graph); scope.add(() => ro.disconnect());

  const outBtn = (band, p, which) => h('button', {
    class: 'btn ghost small', type: 'button', title: `Turn the ${which} filter off`,
    onclick: () => { if (safe.allowOut(band, which)) client.set(p.path, 'Out'); },
  }, `${which} out`);
  const hpControls = (b) => [
    fader(scope, b.x.hpFreq, { label: 'High-pass', guard: safe.hpGuard(b.name) }),
    h('div', { class: 'row' }, choice(scope, b.x.hpType, { label: 'Type', select: true, guard: safe.typeGuard(b.name, 'HP') }), outBtn(b.name, b.x.hpFreq, 'HP'))];
  const lpControls = (b) => [
    fader(scope, b.x.lpFreq, { label: 'Low-pass', guard: safe.plainGuard() }),
    h('div', { class: 'row' }, choice(scope, b.x.lpType, { label: 'Type', select: true, guard: safe.typeGuard(b.name, 'LP') }), outBtn(b.name, b.x.lpFreq, 'LP'))];
  const levelControls = (b) => [
    fader(scope, b.x.gain, { guard: safe.gainGuard(b.name), onValue: (v) => safe.noteBandGain(b.name, v) }),
    choice(scope, b.x.polarity, { guard: safe.typeGuard(b.name, 'polarity') })];

  // One linked crossover point: the lower band's low-pass and the upper band's high-pass move together.
  // The upper band's high-pass is shown and guarded (its floor protects that driver).
  function splitPoint(lower, upper) {
    const freqParam = { ...upper.x.hpFreq, label: `${lower.name} / ${upper.name}` };
    const send = (v) => { const f = formatForDevice(v, 'hz'); client.set(upper.x.hpFreq.path, f); client.set(lower.x.lpFreq.path, f); };
    const note = h('p', { class: 'hint warn', hidden: true });
    const match = h('button', { class: 'btn ghost small', type: 'button', hidden: true }, 'Match them');
    const vals = {};
    const check = () => {
      const msgs = [];
      const fa = vals.lp; const fb = vals.hp;
      if (fa != null && fb != null && fa !== fb) msgs.push(`${lower.name} low-pass ${fa} and ${upper.name} high-pass ${fb} differ`);
      if (vals.lpType && vals.hpType && vals.lpType !== vals.hpType) msgs.push(`filter types differ (${vals.lpType} / ${vals.hpType})`);
      note.hidden = match.hidden = !msgs.length;
      note.textContent = msgs.length ? `${msgs.join('; ')}. Moving this point sets both.` : '';
    };
    scope.sub(lower.x.lpFreq.path, (v) => { vals.lp = v; check(); });
    scope.sub(upper.x.hpFreq.path, (v) => { vals.hp = v; check(); });
    scope.sub(lower.x.lpType.path, (v) => { vals.lpType = v; check(); });
    scope.sub(upper.x.hpType.path, (v) => { vals.hpType = v; check(); });
    // "Match" copies the upper band's high-pass (the protected side) onto the lower band's low-pass.
    match.addEventListener('click', () => {
      if (safe.plainGuard().locked()) { toast('The crossover is locked. Unlock it to make changes.'); return; }
      if (vals.hp && !/^out$/i.test(vals.hp)) client.set(lower.x.lpFreq.path, formatForDevice(parseNumber(vals.hp, 'hz'), 'hz'));
      if (vals.hpType) client.set(lower.x.lpType.path, vals.hpType);
    });
    return h('div', { class: `xo-split from-${lower.name.toLowerCase()} to-${upper.name.toLowerCase()}` },
      h('h3', {}, h('span', { class: `swatch band-${lower.name.toLowerCase()}` }), `${lower.name} / ${upper.name}`, h('span', { class: `swatch band-${upper.name.toLowerCase()}` })),
      fader(scope, freqParam, { label: 'Crossover frequency', sender: send, guard: safe.hpGuard(upper.name) }),
      choice(scope, upper.x.hpType, { label: 'Filter type (both sides)', select: true, guard: safe.typeGuard(upper.name, 'HP'), also: [lower.x.lpType.path] }),
      h('div', { class: 'row' }, match), note);
  }

  const linkToggle = h('label', { class: 'check xo-link' },
    h('input', {
      type: 'checkbox', checked: !linked,
      onchange: (e) => {
        try { localStorage.setItem(LINK_KEY(client), String(!e.target.checked)); } catch { /* ignore */ }
        window.dispatchEvent(new HashChangeEvent('hashchange')); // rebuild this screen
      },
    }), ' Set each filter separately');

  let body;
  if (linked && bands.length > 1) {
    const splits = bands.slice(0, -1).map((b, i) => splitPoint(b, bands[i + 1]));
    const cols = bands.map((b, i) => h('div', { class: `xo-col band-${b.name.toLowerCase()}` },
      h('h3', {}, label(b.name)),
      i === 0 ? hpControls(b) : null, // outer edges keep their own filters
      i === bands.length - 1 ? lpControls(b) : null,
      i > 0 && i < bands.length - 1 ? h('p', { class: 'hint' }, 'Its high-pass and low-pass are the crossover points above.') : null,
      levelControls(b)));
    body = [h('div', { class: 'xo-splits' }, splits), h('div', { class: 'xo-grid' }, cols)];
  } else {
    body = [h('div', { class: 'xo-grid' }, bands.map((b) => h('div', { class: `xo-col band-${b.name.toLowerCase()}` },
      h('h3', {}, label(b.name)), hpControls(b), lpControls(b), levelControls(b))))];
  }

  return h('section', { class: 'editor xover', 'data-locked': 'true' },
    h('header', { class: 'ed-head' }, h('h2', {}, `Crossover · ${bands.length}-way`), h('div', { class: 'ed-tools' }, safe.lockButton, safe.muteAllButton)),
    safe.statusLine,
    h('div', { class: 'master' }, safe.masterFader, h('p', { class: 'hint' }, 'Moves every output band together, keeping their balance. All the way down mutes the outputs.')),
    graph,
    bands.length > 1 ? linkToggle : null,
    ...body,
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
      outs.push(h('div', { class: 'mt-strip' }, m, mute));
    });
  });
  const all = cfg.outputs.flatMap((b) => [MODULES.outputs[b].muteL.path, MODULES.outputs[b].muteR.path]);
  const panic = h('button', { class: 'btn danger small', type: 'button', title: 'Mute every output now',
    onclick: () => { for (const p of all) scope.client.set(p, 'On'); toast('All outputs muted.'); } }, 'Mute all');
  return h('div', { class: 'rail' },
    h('div', { class: 'rail-group' }, h('span', { class: 'rail-title' }, 'In'), h('div', { class: 'mt-row' }, ins)),
    h('div', { class: 'rail-group' }, h('span', { class: 'rail-title' }, 'Out'), h('div', { class: 'mt-row' }, outs), panic));
}

// ---------- Presets ----------
export function presetsView(scope, { currentPath, modifiedPath }) {
  const p = MODULES.presets;
  const list = h('ol', { class: 'presets' });
  const rows = [];
  let current = null;
  for (let i = 1; i <= p.count; i++) {
    const name = h('span', { class: 'pr-name' }, '…');
    const row = h('li', { class: 'pr-row', 'data-id': i },
      h('span', { class: 'pr-num' }, String(i)), name,
      h('button', { class: 'btn small', type: 'button', onclick: () => recall(i, name.textContent) }, 'Recall'),
      i > 1 ? h('button', { class: 'btn ghost small', type: 'button', onclick: () => store(i, name.textContent) }, 'Store here') : null);
    rows.push({ row, name });
    list.append(row);
    // Fetch names with a one-shot get (75 subscriptions would be wasteful).
    const path = p.name(i);
    const l = (e) => { if (e.detail.path === path) name.textContent = e.detail.value || '(empty)'; };
    scope.on(scope.client, 'value', l);
    if (scope.client.values.has(path)) name.textContent = scope.client.values.get(path);
    scope.client.get(path);
  }
  const mark = () => rows.forEach((r, i) => r.row.classList.toggle('current', String(i + 1) === String(current)));
  const status = h('p', { class: 'hint' });
  scope.sub(currentPath, (v) => { current = parseInt(v, 10); mark(); });
  scope.sub(modifiedPath, (v) => { status.textContent = /chang|^1$|true|yes/i.test(v) ? 'The current settings differ from the stored preset.' : ''; });
  function recall(i, n) { if (confirm(`Recall preset ${i} “${n}”? Unsaved changes on the unit are lost.`)) scope.client.set(p.recall, String(i)); }
  function store(i, n) {
    const nm = prompt(`Store the current settings in slot ${i}. Name:`, n && n !== '(empty)' ? n : '');
    if (nm == null) return;
    scope.client.set(p.name(i), nm.slice(0, 16));
    scope.client.set(p.store, String(i));
  }
  return panel('Presets', null, status, h('p', { class: 'hint' }, 'Preset 1 is the factory preset and is read-only.'), list);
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
  return panel('Session log', [h('button', { class: 'btn ghost small', type: 'button', onclick: () => navigator.clipboard?.writeText(scope.client.log.join('\n')) }, 'Copy log')],
    pre, h('div', { class: 'row console' }, input, h('button', { class: 'btn', type: 'button', onclick: send }, 'Send')),
    h('p', { class: 'hint' }, 'Raw commands go straight to the unit. Meter traffic is hidden from this log.'));
}

export { BANDS };
export const fmt = formatForDevice;
