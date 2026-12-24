// Loudspeaker protection for the crossover screen.
//
// The crossover decides which frequencies reach which driver and at what level, so one wrong
// tap can send full-range signal into a compression driver. Safeguards:
//  1. Locked by default. Unlocking asks first and re-locks after 3 minutes without edits.
//  2. High-pass floors for the High and Mid bands. Drags stop at the floor; going below needs confirmation.
//  3. A gain ceiling per band (default +6 dB). Same rule.
//  4. Gain increases bigger than 1 dB are ramped in 1 dB steps; jumps over 6 dB need confirmation.
//  5. Turning a High/Mid high-pass "Out", or choosing a shallow high-pass slope there, needs confirmation.
//  6. Revert puts every crossover value back to how it was before unlocking.
//  7. Mute all outputs, one tap.
import { MODULES } from './catalog.js';
import { parseNumber, formatDisplay } from './codec.js';
import { h, fader, toast } from './ui/widgets.js';

const RELOCK_MS = 3 * 60 * 1000;
const DEFAULT_LIMITS = { highHpMin: 800, midHpMin: 60, gainMax: 6 };
const MASTER_MIN = -60; // at the bottom the master reads −∞ and mutes the outputs

let unlockedUntil = 0; // shared across visits to the screen, cleared on reload
let snapshot = null;

const key = (client, k) => `pa2.${k}.${client.host || 'unit'}`;
const load = (k, d) => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch { return { ...d }; } };
const loadNum = (k, d) => { try { const v = parseFloat(sessionStorage.getItem(k)); return Number.isFinite(v) ? v : d; } catch { return d; } };
const slopeOf = (type) => parseInt(String(type).replace(/\D/g, ''), 10) || 0;

export function xoverSafety(scope, cfg) {
  const { client } = scope;
  const limitsKey = key(client, 'limits');
  const limits = load(limitsKey, DEFAULT_LIMITS);
  const bands = cfg.outputs.map((b) => ({ name: b, x: MODULES.xover.band(cfg.xoBand(b)), out: MODULES.outputs[b] }));
  const masterKey = key(client, 'master');
  let master = loadNum(masterKey, 0);
  const base = {}; // band → gain with the master offset removed
  let mutedByMaster = [];
  const lastSent = {}; // band → gain the master last wrote, to tell its own echoes from user edits

  // ---------- lock ----------
  const isLocked = () => Date.now() > unlockedUntil;
  const touch = () => { if (!isLocked()) unlockedUntil = Date.now() + RELOCK_MS; };
  const lockButton = h('button', { class: 'btn lock', type: 'button' });
  const statusLine = h('p', { class: 'hint xo-status', role: 'status' });
  const renderLock = () => {
    const locked = isLocked();
    lockButton.textContent = locked ? 'Unlock to edit' : 'Lock';
    lockButton.classList.toggle('primary', locked);
    const left = Math.max(0, unlockedUntil - Date.now());
    statusLine.textContent = locked
      ? 'Locked. Crossover settings protect your drivers; unlock to change them.'
      : `Unlocked. Locks again after ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')} without changes.`;
    statusLine.classList.toggle('warn', !locked);
    const root = lockButton.closest('.xover');
    if (root) root.dataset.locked = String(locked);
  };
  lockButton.addEventListener('click', () => {
    if (!isLocked()) { unlockedUntil = 0; renderLock(); return; }
    if (!confirm('Unlock the crossover?\n\nWrong crossover frequencies or gains can damage loudspeakers, compression drivers and tweeters first. Keep the system level low while you make changes.')) return;
    snapshot = Object.fromEntries(bands.flatMap((b) => Object.values(b.x).map((p) => [p.path, client.values.get(p.path)])).filter(([, v]) => v != null));
    unlockedUntil = Date.now() + RELOCK_MS;
    renderLock();
  });
  const tick = setInterval(renderLock, 1000);
  scope.add(() => clearInterval(tick));
  queueMicrotask(renderLock);

  const onLocked = () => {
    toast('The crossover is locked. Unlock it to make changes.');
    lockButton.classList.remove('pulse'); void lockButton.offsetWidth; lockButton.classList.add('pulse');
  };
  const lockedCheck = () => { if (isLocked()) return true; touch(); return false; };

  // ---------- panic ----------
  const allMutes = () => bands.flatMap((b) => [b.out.muteL.path, b.out.muteR.path]);
  const muteAllButton = h('button', {
    class: 'btn danger', type: 'button', title: 'Mute every output now',
    onclick: () => { for (const p of allMutes()) client.set(p, 'On'); toast('All outputs muted.'); },
  }, 'Mute all outputs');

  // ---------- master ----------
  const gainOf = (b) => parseNumber(client.values.get(b.x.gain.path), 'db');
  const ensureBase = (b) => { if (base[b.name] == null && Number.isFinite(gainOf(b))) base[b.name] = gainOf(b) - master; };
  function applyMaster(m) {
    const prev = master;
    master = m;
    try { sessionStorage.setItem(masterKey, String(m)); } catch { /* ignore */ }
    let clipped = false;
    for (const b of bands) {
      ensureBase(b);
      if (base[b.name] == null) continue;
      let g = base[b.name] + m;
      // Raising the master never pushes a band past the ceiling (unless that band already sat above it).
      const ceiling = Math.max(limits.gainMax, base[b.name]);
      if (m > 0 && g > ceiling) { g = ceiling; clipped = true; }
      lastSent[b.name] = Math.min(20, Math.max(-60, g));
      client.set(b.x.gain.path, lastSent[b.name].toFixed(1));
    }
    if (clipped) toast(`Some bands are held at the +${limits.gainMax} dB ceiling.`);
    if (m <= MASTER_MIN && prev > MASTER_MIN) {
      mutedByMaster = allMutes().filter((p) => !/^on$/i.test(client.values.get(p) || ''));
      for (const p of mutedByMaster) client.set(p, 'On');
    } else if (m > MASTER_MIN && prev <= MASTER_MIN) {
      for (const p of mutedByMaster) client.set(p, 'Off');
      mutedByMaster = [];
    }
  }
  const masterParam = { path: 'local:xover-master', label: 'Master', unit: 'db', min: MASTER_MIN, max: 6, step: 0.5, center: 0 };
  const masterFader = fader(scope, masterParam, {
    sender: applyMaster,
    format: (v) => (v <= MASTER_MIN ? '−∞ dB' : formatDisplay(v, 'db')),
    guard: { locked: lockedCheck, onLocked, maxJump: 6, slew: 1 },
  });
  masterFader.classList.add('master-fader');
  masterFader.setValue(master);

  // ---------- per-control guards ----------
  const floorFor = (band) => (band === 'High' ? limits.highHpMin : band === 'Mid' ? limits.midHpMin : null);
  /** For drags on the graph: same rules as dragging a fader. Returns the value to send, or null. */
  const dragValue = (guard, cur, v) => {
    if (guard.locked?.()) { guard.onLocked?.(); return null; }
    const lo = guard.softMin?.(); const hi = guard.softMax?.();
    const c = Number.isFinite(cur) ? cur : null;
    if (lo != null && v < lo) v = Math.min(lo, c ?? lo);
    if (hi != null && v > hi) v = Math.max(hi, c ?? hi);
    return v;
  };
  return {
    lockButton, statusLine, muteAllButton, masterFader, dragValue,
    plainGuard: () => ({ locked: lockedCheck, onLocked }),
    hpGuard: (band) => ({
      locked: lockedCheck, onLocked,
      softMin: () => floorFor(band),
      limitText: (v) => `High-pass for the ${band} band at ${formatDisplay(v, 'hz')} is below its ${formatDisplay(floorFor(band), 'hz')} protection limit.\n\nLow frequencies into a ${band === 'High' ? 'compression driver or tweeter' : 'mid driver'} can destroy it. Set it anyway?`,
    }),
    gainGuard: () => ({
      locked: lockedCheck, onLocked, maxJump: 6, slew: 1,
      softMax: () => limits.gainMax,
      limitText: (v) => `${formatDisplay(v, 'db')} is above the +${limits.gainMax} dB ceiling. Set it anyway?`,
    }),
    typeGuard: (band, kind) => (v) => {
      if (lockedCheck()) { onLocked(); return false; }
      if (kind === 'HP' && band !== 'Low' && slopeOf(v) < 18) {
        return confirm(`${v} is a shallow high-pass slope for the ${band} band: more low-frequency energy reaches the driver. Use it anyway?`);
      }
      return true;
    },
    allowOut: (band, which) => {
      if (lockedCheck()) { onLocked(); return false; }
      if (which === 'HP' && band !== 'Low') {
        return confirm(`Turn the ${band} band's high-pass filter OFF?\n\nThe ${band === 'High' ? 'high-frequency driver' : 'mid driver'} would get full-range signal, which can destroy it within seconds.`);
      }
      return true;
    },
    noteBandGain: (band, v) => {
      // Keep the master's reference in step with direct edits to a band's gain.
      const b = bands.find((x) => x.name === band);
      if (!b || !Number.isFinite(v)) return;
      if (lastSent[band] != null && Math.abs(v - lastSent[band]) < 0.05) return;
      base[band] = v - master;
    },
    limitsPanel: limitsPanel(),
  };

  function limitsPanel() {
    const num = (label, k, unit, min, max) => {
      const input = h('input', { type: 'text', inputmode: 'decimal', value: String(limits[k]), 'aria-label': label });
      input.addEventListener('change', () => {
        const v = parseFloat(input.value.replace(',', '.'));
        if (lockedCheck()) { onLocked(); input.value = String(limits[k]); return; }
        if (!Number.isFinite(v) || v < min || v > max) { toast(`${label}: enter ${min}–${max} ${unit}.`); input.value = String(limits[k]); return; }
        limits[k] = v;
        try { localStorage.setItem(limitsKey, JSON.stringify(limits)); } catch { /* ignore */ }
        toast(`${label} set to ${v} ${unit}.`);
      });
      return h('label', { class: 'field' }, h('span', { class: 'field-label' }, `${label} (${unit})`), input);
    };
    const revert = h('button', {
      class: 'btn ghost', type: 'button',
      onclick: () => {
        if (lockedCheck()) { onLocked(); return; }
        if (!snapshot) { toast('Nothing to revert yet.'); return; }
        if (!confirm('Put every crossover setting back to how it was before you unlocked?')) return;
        for (const [p, v] of Object.entries(snapshot)) client.set(p, v);
        toast('Crossover reverted.');
      },
    }, 'Revert to before unlocking');
    return h('details', { class: 'limits' },
      h('summary', {}, 'Protection limits and revert'),
      h('p', { class: 'hint' }, 'Limits are stored on this device, per PA2. They stop drags and ask before typed values go past them. Set them to suit your drivers.'),
      h('div', { class: 'controls' },
        num('Mid band high-pass floor', 'midHpMin', 'Hz', 20, 1000),
        num('High band high-pass floor', 'highHpMin', 'Hz', 200, 5000),
        num('Band gain ceiling', 'gainMax', 'dB', -20, 20)),
      h('div', { class: 'row' }, revert));
  }
}
