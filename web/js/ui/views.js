// Editor views, one per processing block.
import { MODULES, BANDS, GEQ_BANDS } from '../catalog.js';
import { parseNumber, formatForDevice, formatDisplay } from '../codec.js';
import { h, fader, toggle, choice, actionButton, meterBar, toast } from './widgets.js';
import { peqGraph, crossoverGraph, rtaGraph, geqDraw, afsGraph, bandColor } from './graphs.js';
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
// Matches the original AFS screen: the 12 notch filters as a graph and a table (frequency, depth, Q,
// fixed or live), mode and content type, lift time, number of fixed filters, Clear Live / Clear All /
// Live Lift. The ring-out that places fixed filters runs from the PA2's AFS wizard.
export function afsView(scope) {
  const m = MODULES.afs;
  let fixed = 0;
  // The original app marks the highest-numbered filters as fixed: with 4 fixed filters, 9–12 are fixed.
  const isFixed = (i) => i >= 12 - fixed;
  const graph = afsGraph(scope, m.filters, { isFixed });
  const rows = m.filters.map((f, i) => {
    const cells = { freq: h('td', {}, '—'), gain: h('td', {}, '—'), q: h('td', {}, '—'), mode: h('td', { class: 'afs-mode' }, '') };
    const vals = {};
    const render = () => {
      const used = Number.isFinite(vals.gain) && vals.gain < -0.05;
      cells.freq.textContent = used && Number.isFinite(vals.freq) ? formatDisplay(vals.freq, 'hz') : '—';
      cells.gain.textContent = used ? formatDisplay(vals.gain, 'db') : '—';
      cells.q.textContent = used && Number.isFinite(vals.q) ? vals.q.toFixed(1) : '—';
      cells.mode.textContent = isFixed(i) ? 'Fixed' : 'Live';
      row.classList.toggle('unused', !used);
    };
    const row = h('tr', { style: { '--band': bandColor(i) } }, h('th', { scope: 'row' }, h('span', { class: 'dot' }), String(i + 1)), cells.freq, cells.gain, cells.q, cells.mode);
    row.render = render;
    scope.sub(f.freq.path, (v) => { vals.freq = parseNumber(v, 'hz'); render(); });
    scope.sub(f.gain.path, (v) => { vals.gain = parseNumber(v, 'db'); render(); });
    scope.sub(f.q.path, (v) => { vals.q = parseFloat(v); render(); });
    return row;
  });
  scope.sub(m.fixed.path, (v) => { fixed = Math.max(0, Math.min(12, parseInt(v, 10) || 0)); rows.forEach((r) => r.render()); graph.redraw(); });
  const table = h('table', { class: 'afs-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Filter'), h('th', { scope: 'col' }, 'Frequency'), h('th', { scope: 'col' }, 'Depth'), h('th', { scope: 'col' }, 'Q'), h('th', { scope: 'col' }, 'Mode'))),
    h('tbody', {}, rows));
  return panel('Advanced Feedback Suppression', [toggle(scope, m.enable)],
    graph,
    h('div', { class: 'afs-table-wrap' }, table),
    h('div', { class: 'controls' },
      choice(scope, m.mode), choice(scope, m.content),
      fader(scope, m.fixed), fader(scope, m.liftTime, { label: 'Lift after' })),
    h('div', { class: 'row' }, actionButton(scope, m.clearLive), actionButton(scope, m.clearAll, { confirmText: 'Clear all AFS filters, including fixed ones?' }), toggle(scope, m.liftEnable)),
    h('p', { class: 'hint' }, 'Fixed filters are placed by the ring-out in the PA2’s AFS wizard and stay put; live filters follow feedback during the show and are lifted after the lift time when Live Lift is on. Dashed curves are live filters.'));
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
// Bands are shown low → high. Neighbouring bands share a crossover point: a band's low-pass and the
// next band's high-pass. Each such pair has a "follow" link (on by default): while linked, changing the
// frequency or filter type of either one sets the other to match. Unlink a pair to set them separately.
const LINKS_KEY = (client) => `pa2.xolinks.${client.host || 'unit'}`;

export function xoverView(scope, cfg) {
  const { client } = scope;
  const safe = xoverSafety(scope, cfg);
  const order = ['Low', 'Mid', 'High'].filter((b) => cfg.outputs.includes(b));
  const bands = order.map((name) => ({ name, x: MODULES.xover.band(cfg.xoBand(name)) }));
  const label = (b) => (cfg.monoSub && b === 'Low' ? 'Low (mono sub)' : b);

  // One link per neighbouring pair, keyed "Low-Mid" / "Mid-High" (or "Low-High" for 2-way).
  let links = {};
  try { links = JSON.parse(localStorage.getItem(LINKS_KEY(client)) || '{}'); } catch { /* defaults */ }
  const pairKey = (i) => `${bands[i].name}-${bands[i + 1].name}`;
  const isLinked = (i) => links[pairKey(i)] !== false;
  const linkBoxes = {}; // pairKey → checkboxes showing that link (one in each band)

  const graph = crossoverGraph(scope);
  const state = bands.map((b) => ({ name: b.name }));
  const redraw = () => requestAnimationFrame(() => graph.update(state));

  const cols = bands.map((b, i) => {
    const s = state[i];
    for (const [k, p] of Object.entries(b.x)) {
      scope.sub(p.path, (v) => {
        if (k === 'hpFreq' || k === 'lpFreq') s[k] = /^out$/i.test(v) ? NaN : parseNumber(v, 'hz');
        else if (k === 'gain') s.gain = parseNumber(v, 'db');
        else s[k] = v;
        redraw();
      });
    }
    const below = i > 0 ? i - 1 : null; // pair index shared with the band below (this band's high-pass)
    const above = i < bands.length - 1 ? i : null; // pair index shared with the band above (this band's low-pass)
    const lowerOf = (k) => bands[k];
    const upperOf = (k) => bands[k + 1];

    // Frequency writes go to this filter and, when its pair is linked, to the partner filter too.
    const freqSender = (own, partner, pair) => (v) => {
      const f = formatForDevice(v, 'hz');
      client.set(own, f);
      if (pair != null && isLinked(pair)) client.set(partner, f);
    };
    // A linked low-pass moves the upper band's high-pass, so it gets that high-pass's protection too.
    const hpGuard = safe.hpGuard(b.name);
    const lpGuard = above == null ? safe.plainGuard() : (() => {
      const up = safe.hpGuard(upperOf(above).name);
      return { ...up, softMin: () => (isLinked(above) ? up.softMin() : null) };
    })();
    const typeGuardFor = (kind, pair) => {
      const own = safe.typeGuard(b.name, kind);
      if (kind !== 'LP' || pair == null) return own;
      const up = safe.typeGuard(upperOf(pair).name, 'HP');
      return (v, cur) => (isLinked(pair) ? up(v, cur) : own(v, cur));
    };

    const linkBox = (pair, partnerText) => {
      const key = pairKey(pair);
      const box = h('input', {
        type: 'checkbox', checked: isLinked(pair),
        onchange: (e) => {
          links[key] = e.target.checked;
          try { localStorage.setItem(LINKS_KEY(client), JSON.stringify(links)); } catch { /* ignore */ }
          for (const other of linkBoxes[key]) other.checked = e.target.checked;
          toast(e.target.checked ? `${key.replace('-', ' and ')} crossover point linked: the next change sets both.` : `${key.replace('-', ' and ')} filters unlinked.`);
        },
      });
      (linkBoxes[key] ||= []).push(box);
      const diff = h('span', { class: 'xo-diff' });
      const lo = lowerOf(pair); const up = upperOf(pair);
      const vals = {};
      const check = () => {
        const differs = (vals.lp && vals.hp && vals.lp !== vals.hp) || (vals.lt && vals.ht && vals.lt !== vals.ht);
        diff.textContent = differs && box.checked ? ' (currently different)' : '';
      };
      scope.sub(lo.x.lpFreq.path, (v) => { vals.lp = v; check(); });
      scope.sub(up.x.hpFreq.path, (v) => { vals.hp = v; check(); });
      scope.sub(lo.x.lpType.path, (v) => { vals.lt = v; check(); });
      scope.sub(up.x.hpType.path, (v) => { vals.ht = v; check(); });
      box.addEventListener('change', check);
      return h('label', { class: 'check xo-link' }, box, ` Follow ${partnerText}`, diff);
    };

    const outBtn = (p, which) => h('button', {
      class: 'btn ghost small', type: 'button', title: `Turn the ${which} filter off`,
      onclick: () => { if (safe.allowOut(b.name, which)) client.set(p.path, 'Out'); },
    }, `${which} out`);

    return h('div', { class: `xo-col band-${b.name.toLowerCase()}` },
      h('h3', {}, label(b.name)),
      fader(scope, b.x.hpFreq, {
        label: 'High-pass', guard: hpGuard,
        sender: freqSender(b.x.hpFreq.path, below != null ? lowerOf(below).x.lpFreq.path : null, below),
      }),
      h('div', { class: 'row' },
        choice(scope, b.x.hpType, { label: 'Type', select: true, guard: safe.typeGuard(b.name, 'HP'), also: () => (below != null && isLinked(below) ? [lowerOf(below).x.lpType.path] : []) }),
        outBtn(b.x.hpFreq, 'HP')),
      below != null ? linkBox(below, `${lowerOf(below).name} low-pass`) : null,
      fader(scope, b.x.lpFreq, {
        label: 'Low-pass', guard: lpGuard,
        sender: freqSender(b.x.lpFreq.path, above != null ? upperOf(above).x.hpFreq.path : null, above),
      }),
      h('div', { class: 'row' },
        choice(scope, b.x.lpType, { label: 'Type', select: true, guard: typeGuardFor('LP', above), also: () => (above != null && isLinked(above) ? [upperOf(above).x.hpType.path] : []) }),
        outBtn(b.x.lpFreq, 'LP')),
      above != null ? linkBox(above, `${upperOf(above).name} high-pass`) : null,
      fader(scope, b.x.gain, { guard: safe.gainGuard(b.name), onValue: (v) => safe.noteBandGain(b.name, v) }),
      choice(scope, b.x.polarity, { guard: safe.typeGuard(b.name, 'polarity') }));
  });
  const ro = new ResizeObserver(redraw); ro.observe(graph); scope.add(() => ro.disconnect());
  return h('section', { class: 'editor xover', 'data-locked': 'true' },
    h('header', { class: 'ed-head' }, h('h2', {}, `Crossover · ${bands.length}-way`), h('div', { class: 'ed-tools' }, safe.lockButton, safe.muteAllButton)),
    safe.statusLine,
    h('div', { class: 'master' }, safe.masterFader, h('p', { class: 'hint' }, 'Moves every output band together, keeping their balance. All the way down mutes the outputs.')),
    graph,
    h('div', { class: 'xo-grid' }, cols),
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
