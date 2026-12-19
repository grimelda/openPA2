// Small DOM toolkit + controls bound to device parameters.
import { parseNumber, formatDisplay, formatForDevice } from '../codec.js';

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
}

/**
 * A view scope: collects subscriptions and listeners so that leaving a view releases them all.
 * Every control registers here; app.js disposes the scope on navigation.
 */
export class Scope {
  constructor(client) { this.client = client; this.disposers = []; }
  sub(path, fn) {
    this.disposers.push(this.client.subscribe(path));
    if (fn) {
      const l = (e) => { if (e.detail.path === path) fn(e.detail.value, e.detail.local); };
      this.client.addEventListener('value', l);
      this.disposers.push(() => this.client.removeEventListener('value', l));
      if (this.client.values.has(path)) fn(this.client.values.get(path), false);
    }
  }
  on(target, type, fn) { target.addEventListener(type, fn); this.disposers.push(() => target.removeEventListener(type, fn)); }
  add(fn) { this.disposers.push(fn); }
  dispose() { for (const d of this.disposers.splice(0).reverse()) { try { d(); } catch { /* ignore */ } } }
}

// ---------- value mapping ----------
export function toNorm(p, v) {
  if (!Number.isFinite(v)) return v === Infinity ? 1 : 0;
  const c = Math.min(p.max, Math.max(p.min, v));
  return p.log ? Math.log(c / p.min) / Math.log(p.max / p.min) : (c - p.min) / (p.max - p.min);
}
export function fromNorm(p, n) {
  n = Math.min(1, Math.max(0, n));
  let v = p.log ? p.min * (p.max / p.min) ** n : p.min + n * (p.max - p.min);
  const step = p.step ?? (p.unit === 'hz' ? (v < 100 ? 0.5 : v < 1000 ? 1 : 10) : p.unit === 'q' ? 0.1 : 0.1);
  v = Math.round(v / step) * step;
  return Math.min(p.max, Math.max(p.min, +v.toFixed(4)));
}

// ---------- Fader ----------
// Pointer-driven fader (horizontal or vertical) with keyboard, wheel, fine-adjust (Shift / two fingers)
// and double-click reset. Writes through the client, which coalesces bursts.
export function fader(scope, p, { vertical = false, compact = false, label = p.label, onValue } = {}) {
  const fill = h('div', { class: 'fd-fill' });
  const knob = h('div', { class: 'fd-knob' });
  const track = h('div', { class: 'fd-track' }, fill, knob);
  const readout = h('output', { class: 'fd-val' }, '—');
  const el = h('div', {
    class: `fader ${vertical ? 'v' : 'h'} ${compact ? 'compact' : ''}`,
    role: 'slider', tabindex: 0, 'aria-label': label, 'aria-valuemin': p.min, 'aria-valuemax': p.max,
  }, h('span', { class: 'fd-label' }, label), track, readout);
  if (p.center !== undefined) el.classList.add('bipolar');
  let value = NaN; let dragging = false; let outState = null;

  const render = () => {
    const n = outState ? (outState === 'low' ? 0 : 1) : toNorm(p, value);
    const c = p.center !== undefined ? toNorm(p, p.center) : 0;
    const a = Math.min(n, c); const b = Math.max(n, c);
    if (vertical) { fill.style.bottom = `${a * 100}%`; fill.style.height = `${(b - a) * 100}%`; knob.style.bottom = `${n * 100}%`; }
    else { fill.style.left = `${a * 100}%`; fill.style.width = `${(b - a) * 100}%`; knob.style.left = `${n * 100}%`; }
    const text = outState ? 'Out' : formatDisplay(value, p.unit);
    const shown = compact && p.unit === 'db' && Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(1)}` : text;
    readout.textContent = shown;
    el.setAttribute('aria-valuenow', Number.isFinite(value) ? value : 0);
    el.setAttribute('aria-valuetext', text);
    el.classList.toggle('unknown', !outState && !Number.isFinite(value) && value !== Infinity);
  };

  const commit = (v) => {
    value = v; outState = null; render();
    scope.client.set(p.path, formatForDevice(v, p.unit));
    onValue?.(v);
  };

  scope.sub(p.path, (raw) => {
    if (dragging) return;
    if (/^out$/i.test(raw)) { outState = p.out || 'low'; value = NaN; } else { outState = null; value = parseNumber(raw, p.unit); }
    render(); onValue?.(value);
  });

  let start = null;
  const posToNorm = (e) => {
    const r = track.getBoundingClientRect();
    return vertical ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    el.setPointerCapture(e.pointerId); dragging = true; el.classList.add('active');
    const startNorm = Number.isFinite(value) ? toNorm(p, value) : posToNorm(e);
    // Relative drag (no jump on touch); Shift = 10x finer.
    start = { x: e.clientX, y: e.clientY, n: e.target === track || e.target === fill ? posToNorm(e) : startNorm };
    if (e.target === track || e.target === fill) commit(fromNorm(p, start.n));
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!start) return;
    const r = track.getBoundingClientRect();
    const span = vertical ? r.height : r.width;
    const d = vertical ? (start.y - e.clientY) : (e.clientX - start.x);
    const fine = e.shiftKey ? 0.1 : 1;
    const v = fromNorm(p, start.n + (d / span) * fine);
    if (v !== value) commit(v);
  });
  const end = () => { start = null; dragging = false; el.classList.remove('active'); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('dblclick', () => commit(p.center ?? p.min));
  el.addEventListener('keydown', (e) => {
    const big = e.shiftKey ? 10 : 1;
    const stepN = (p.log ? 0.01 : (p.step ?? (p.max - p.min) / 200) / (p.max - p.min)) * big;
    const n = Number.isFinite(value) ? toNorm(p, value) : 0.5;
    let next = null;
    if (['ArrowUp', 'ArrowRight'].includes(e.key)) next = n + stepN;
    if (['ArrowDown', 'ArrowLeft'].includes(e.key)) next = n - stepN;
    if (e.key === 'PageUp') next = n + 0.1;
    if (e.key === 'PageDown') next = n - 0.1;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = 1;
    if (next !== null) { e.preventDefault(); commit(fromNorm(p, next)); }
  });
  el.addEventListener('wheel', (e) => {
    if (!el.matches(':hover')) return;
    e.preventDefault();
    const n = Number.isFinite(value) ? toNorm(p, value) : 0.5;
    commit(fromNorm(p, n - Math.sign(e.deltaY) * (e.shiftKey ? 0.002 : 0.01)));
  }, { passive: false });
  // Tap the readout to type an exact value.
  readout.addEventListener('click', (e) => {
    e.stopPropagation();
    const txt = prompt(`${label} (${formatDisplay(p.min, p.unit)} … ${formatDisplay(p.max, p.unit)})`, Number.isFinite(value) ? String(+value.toFixed(2)) : '');
    if (txt == null) return;
    let v = parseFloat(txt.replace(',', '.'));
    if (/k/i.test(txt)) v *= 1000;
    if (Number.isFinite(v)) commit(Math.min(p.max, Math.max(p.min, v)));
  });
  readout.addEventListener('pointerdown', (e) => e.stopPropagation());
  render();
  el.setOut = p.out ? (on) => { if (on) { outState = p.out; scope.client.set(p.path, 'Out'); render(); } else commit(p.out === 'low' ? p.min : p.max); } : null;
  return el;
}

// ---------- Toggle ----------
export function toggle(scope, p, { label = p.label, onText = 'On', offText = 'Off', invert = false, cls = '' } = {}) {
  const btn = h('button', { class: `toggle ${cls}`, type: 'button', 'aria-pressed': 'false' },
    h('span', { class: 'led' }), h('span', { class: 'tg-label' }, label));
  let on = false;
  const render = () => {
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('on', invert ? !on : on);
    btn.title = `${label}: ${on ? onText : offText}`;
  };
  scope.sub(p.path, (v) => { on = /^on$/i.test(v) || v === '1'; render(); });
  btn.addEventListener('click', () => { on = !on; render(); scope.client.set(p.path, on ? 'On' : 'Off'); });
  render();
  return btn;
}

// ---------- Segmented choice ----------
export function choice(scope, p, { label = p.label, labels = {}, select = p.options.length > 4 } = {}) {
  let current = null;
  if (select) {
    const sel = h('select', { 'aria-label': label }, p.options.map((o) => h('option', { value: o }, labels[o] || o)));
    scope.sub(p.path, (v) => { current = v; if (!p.options.includes(v)) sel.append(h('option', { value: v }, v)); sel.value = v; });
    sel.addEventListener('change', () => scope.client.set(p.path, sel.value));
    return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), sel);
  }
  const btns = p.options.map((o) => h('button', { type: 'button', role: 'radio', 'aria-checked': 'false', onclick: () => { scope.client.set(p.path, o); set(o); } }, labels[o] || o));
  const set = (v) => { current = v; btns.forEach((b, i) => b.setAttribute('aria-checked', String(p.options[i] === v))); };
  scope.sub(p.path, set);
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, label), h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label }, btns));
}

export function actionButton(scope, p, { confirmText } = {}) {
  return h('button', {
    type: 'button', class: 'btn',
    onclick: () => { if (!confirmText || confirm(confirmText)) scope.client.trigger(p.path, p.value); },
  }, p.label);
}

// ---------- Meter ----------
// Same display law as the original app: −120…−48 and −48…−30 each get a small slice,
// −30…0 dB gets most of the height.
export function meterNorm(db) {
  if (!Number.isFinite(db)) return 0;
  if (db <= -48) return Math.max(0, (db + 120) / 72) * 0.0588;
  if (db <= -30) return 0.0588 + ((db + 48) / 18) * 0.0588;
  return Math.min(1, 0.1176 + ((db + 30) / 30) * 0.8824);
}

export function meterBar(scope, p, label = p.label) {
  const bar = h('div', { class: 'mt-bar' });
  const peak = h('div', { class: 'mt-peak' });
  const el = h('div', { class: 'meter', title: label }, h('div', { class: 'mt-track' }, bar, peak), h('span', { class: 'mt-label' }, label));
  let pk = 0; let pkT = 0;
  scope.sub(p.path, (v) => {
    const db = parseNumber(v, 'db');
    const n = meterNorm(db);
    bar.style.clipPath = `inset(${((1 - n) * 100).toFixed(1)}% 0 0 0)`;
    el.classList.toggle('hot', db > -6);
    el.classList.toggle('clip', db > -1);
    const now = performance.now();
    if (n >= pk || now - pkT > 1500) { pk = n; pkT = now; }
    peak.style.bottom = `${pk * 100}%`;
  });
  return el;
}
