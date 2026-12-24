// Small DOM toolkit + controls bound to device parameters.
import { parseNumber, formatDisplay, formatForDevice } from '../codec.js';

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; }
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
}

// ---------- Arming ----------
// Controls don't react to a passing swipe or scroll wheel. Touch: tap a control once to arm it (it lights
// up), then drag. Mouse: click-drag works directly, and the wheel only adjusts the control you clicked
// or focused. Arming ends when you tap elsewhere or after 6 s without input.
let armedEl = null; let armTimer = 0;
const ARM_IDLE_MS = 6000;
export function arm(el) {
  if (armedEl && armedEl !== el) armedEl.classList.remove('armed');
  armedEl = el; el.classList.add('armed');
  bumpArm();
}
export function disarm() { armedEl?.classList.remove('armed'); armedEl = null; clearTimeout(armTimer); }
export function isArmed(el) { return armedEl === el; }
export function bumpArm() { clearTimeout(armTimer); armTimer = setTimeout(disarm, ARM_IDLE_MS); }
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => { if (armedEl && !armedEl.contains(e.target)) disarm(); }, true);
}
/**
 * Gate for a control's pointerdown: returns true when the press should edit. An unarmed touch/pen
 * press returns false; if it ends as a tap (no scroll), the control is armed for the next press.
 */
export function armGate(el, e) {
  if (e.pointerType === 'mouse') { arm(el); return true; }
  if (isArmed(el)) { bumpArm(); return true; }
  const x = e.clientX; const y = e.clientY;
  const up = (u) => { cleanup(); if (Math.hypot(u.clientX - x, u.clientY - y) < 12) arm(el); };
  const cancel = () => cleanup();
  const cleanup = () => { el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', cancel); };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', cancel);
  return false;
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
// and double-click reset to centre. Writes through the client, which coalesces bursts.
/**
 * guard (optional), for parameters that can damage loudspeakers:
 *   locked()          → true blocks all input (onLocked() is called to explain why)
 *   softMin() / softMax() → protective limit; dragging stops there, typed values past it need confirmation
 *   limitText(v)      → the confirmation question for going past the limit
 *   maxJump           → an increase bigger than this (in display units) from a typed value or double-click needs confirmation
 *   slew              → increases larger than this are ramped in steps of this size (≈80 ms apart)
 */
export function fader(scope, p, { vertical = false, compact = false, label = p.label, onValue, guard = null, sender = null, format = null } = {}) {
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
    const text = outState ? 'Out' : format ? format(value) : formatDisplay(value, p.unit);
    const shown = compact && vertical && p.unit === 'db' && Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(1)}` : text;
    readout.textContent = shown;
    el.setAttribute('aria-valuenow', Number.isFinite(value) ? value : 0);
    el.setAttribute('aria-valuetext', text);
    el.classList.toggle('unknown', !outState && !Number.isFinite(value) && value !== Infinity);
  };

  let allowPastLimit = false; let ramp = null;
  // sender: for app-side controls (e.g. the crossover master) that aren't a single device parameter.
  const send = sender || ((v) => scope.client.set(p.path, formatForDevice(v, p.unit)));
  // jump = a discrete change (typed value, double-click, page keys), not a drag step.
  const commit = (v, jump = false) => {
    if (guard) {
      if (guard.locked?.()) { guard.onLocked?.(); render(); return; }
      const lo = guard.softMin?.(); const hi = guard.softMax?.();
      const past = (lo != null && v < lo) || (hi != null && v > hi);
      if (past && !allowPastLimit) {
        // Drags stop at the protective limit (or where they started, if already past it).
        if (!jump) { const cur = Number.isFinite(value) ? value : null; v = lo != null && v < lo ? Math.min(lo, cur ?? lo) : Math.max(hi, cur ?? hi); }
        else if (guard.allowPast) { if (!guard.allowPast(v)) { render(); return; } } // shared unlock, not per fader
        else if (confirm(guard.limitText ? guard.limitText(v) : `${formatDisplay(v, p.unit)} is outside the safe range. Set it anyway?`)) allowPastLimit = true;
        else { render(); return; }
      }
      const from = Number.isFinite(value) ? value : null;
      if (jump && guard.maxJump && from != null && v - from > guard.maxJump
        && !confirm(`Raise ${label} by ${(v - from).toFixed(1)} dB in one step, to ${formatDisplay(v, p.unit)}?`)) { render(); return; }
      clearInterval(ramp); ramp = null;
      if (guard.slew && from != null && v - from > guard.slew && (guard.slewAbove == null || v > guard.slewAbove)) {
        // Ramp increases so a mistake is audible before it reaches full level.
        let cur = from;
        value = v; outState = null; render(); onValue?.(v);
        ramp = setInterval(() => {
          cur = Math.min(v, cur + guard.slew);
          send(cur);
          if (cur >= v) { clearInterval(ramp); ramp = null; }
        }, 80);
        return;
      }
    }
    value = v; outState = null; render();
    send(v);
    onValue?.(v);
  };
  scope.add(() => clearInterval(ramp));

  if (!String(p.path).startsWith('local:')) scope.sub(p.path, (raw) => {
    if (dragging) return;
    if (/^out$/i.test(raw)) { outState = p.out || 'low'; value = NaN; } else { outState = null; value = parseNumber(raw, p.unit); }
    render(); onValue?.(value);
  });

  // Drags are relative: pressing anywhere on the fader grabs it where it stands, and only movement
  // from there changes the value. Shift = 10x finer.
  let start = null; let presses = 0;
  const DEAD_PX = 3; // finger jitter during a tap or hold isn't a drag
  const along = (e) => (vertical ? -e.clientY : e.clientX);
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || start) return;
    if (!armGate(el, e)) { presses = 0; return; } // first tap only arms, so a swipe past the fader can't move it
    presses++;
    e.preventDefault();
    if (!outState && Number.isNaN(value)) { toast(`${label}: not read from the unit yet. Tap the value to type one.`); return; }
    el.setPointerCapture(e.pointerId); dragging = true; el.classList.add('active');
    start = { id: e.pointerId, at: along(e), n: outState ? (outState === 'low' ? 0 : 1) : toNorm(p, value), fine: e.shiftKey, moved: false };
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== start?.id) return;
    bumpArm();
    const at = along(e);
    if (!start.moved) {
      if (Math.abs(at - start.at) < DEAD_PX) return;
      start.moved = true; start.at += Math.sign(at - start.at) * DEAD_PX;
    }
    const r = track.getBoundingClientRect();
    const norm = () => start.n + ((at - start.at) / (vertical ? r.height : r.width)) * (start.fine ? 0.1 : 1);
    // Pressing or releasing Shift mid-drag continues from here instead of rescaling the whole drag.
    if (e.shiftKey !== start.fine) { start.n = norm(); start.at = at; start.fine = e.shiftKey; }
    const v = fromNorm(p, norm());
    if (v !== value) commit(v);
  });
  const end = (e) => { if (e.pointerId !== start?.id) return; start = null; dragging = false; el.classList.remove('active'); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  // Double-click returns to the centre (0 dB). Controls without one don't reset: their minimum (20 Hz, −∞)
  // would be a huge jump. The tap that arms a touch control doesn't count as the first of the two.
  el.addEventListener('dblclick', () => { if (p.center !== undefined && presses >= 2) commit(p.center, true); });
  el.addEventListener('focus', () => arm(el));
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
    if (next !== null) { e.preventDefault(); bumpArm(); commit(fromNorm(p, next), ['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)); }
  });
  el.addEventListener('wheel', (e) => {
    if (!isArmed(el)) return; // scrolling the page over an unarmed fader leaves it alone
    e.preventDefault(); bumpArm();
    const n = Number.isFinite(value) ? toNorm(p, value) : 0.5;
    commit(fromNorm(p, n - Math.sign(e.deltaY) * (e.shiftKey ? 0.002 : 0.01)));
  }, { passive: false });
  // Tap the readout to type an exact value.
  readout.addEventListener('click', (e) => {
    e.stopPropagation();
    if (guard?.locked?.()) { guard.onLocked?.(); return; }
    const txt = prompt(`${label} (${formatDisplay(p.min, p.unit)} … ${formatDisplay(p.max, p.unit)})`, Number.isFinite(value) ? String(+value.toFixed(2)) : '');
    if (txt == null) return;
    let v = parseFloat(txt.replace(',', '.'));
    if (/k/i.test(txt)) v *= 1000;
    if (Number.isFinite(v)) commit(Math.min(p.max, Math.max(p.min, v)), true);
  });
  readout.addEventListener('pointerdown', (e) => e.stopPropagation());
  render();
  el.refresh = render;
  el.setValue = (v) => { if (!dragging) { value = v; render(); } };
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
export function choice(scope, p, { label = p.label, labels = {}, select = p.options.length > 4, guard = null, also = [] } = {}) {
  let current = null;
  const ok = (v) => { if (guard && !guard(v, current)) return false; for (const x of (typeof also === 'function' ? also() : also)) scope.client.set(x, v); return true; };
  if (select) {
    const sel = h('select', { 'aria-label': label }, p.options.map((o) => h('option', { value: o }, labels[o] || o)));
    scope.sub(p.path, (v) => { current = v; if (!p.options.includes(v)) sel.append(h('option', { value: v }, v)); sel.value = v; });
    sel.addEventListener('change', () => { if (ok(sel.value)) scope.client.set(p.path, sel.value); else sel.value = current; });
    return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), sel);
  }
  const btns = p.options.map((o) => h('button', { type: 'button', role: 'radio', 'aria-checked': 'false', onclick: () => { if (!ok(o)) return; scope.client.set(p.path, o); set(o); } }, labels[o] || o));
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

/** Short non-blocking message at the bottom of the screen. */
export function toast(msg, kind = '') {
  let box = document.querySelector('.toasts');
  if (!box) { box = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(box); }
  if ([...box.children].some((c) => c.textContent === msg)) return;
  const t = h('div', { class: `toast ${kind}` }, msg);
  box.append(t);
  setTimeout(() => t.remove(), 3200);
}
