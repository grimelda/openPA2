// A software DriveRack PA2 that speaks the line protocol. Used by the in-browser demo
// and by sim/pa2-sim.mjs (a real TCP/UDP device on port 19272 for testing).
import { tokenize, formatAsDevice, parseNumber, HELLO, LOGIN_OK, LOGIN_FAIL } from './codec.js';
import { allParams, DEVICE, CROSSOVER_AT, MODULES, GEQ_HZ } from './catalog.js';
import { sv } from './codec.js';
import { WIZARD, simAfsWizardNext } from './afs-wizard.js';

const norm = (p) => p.replace(/\\%$/, '');

export class SimDevice {
  constructor({ name = 'PA2 (simulated)', password = 'administrator' } = {}) {
    this.password = password;
    this.params = new Map();
    this.values = new Map();
    this.values.set(DEVICE.model, 'dbxDriveRackPA2');
    this.values.set(DEVICE.name, name);
    this.values.set(DEVICE.version, '1.2.0.1');
    this.values.set(DEVICE.deviceName, name);
    this.values.set(DEVICE.hwVersion, '1.0');
    this.values.set(DEVICE.presetModified, 'Unchanged');
    this.values.set(DEVICE.currentPreset, '1');
    this.values.set(CROSSOVER_AT.numBands, '3');
    this.values.set(DEVICE.outputFormat, 'Stereo 3-Way');
    this.values.set(CROSSOVER_AT.monoSub, '0');
    for (const p of allParams()) {
      this.params.set(p.path, p);
      if (p.kind === 'meter' || p.kind === 'action') continue;
      this.values.set(p.path, this.initial(p));
    }
    for (let i = 1; i <= 75; i++) this.values.set(MODULES.presets.name(i), i <= 6 ? ['Main PA', 'Wedges', 'Speech', 'DJ night', 'Acoustic', 'Rehearsal'][i - 1] : `Preset ${i}`);
    // Stored presets: slot -> snapshot of every preset parameter. Slots 1-6 differ in compressor
    // threshold so a test can tell them apart; the others hold the defaults.
    this.presetData = new Map();
    this.defaultPreset = this.snapshot();
    const thr = MODULES.comp.threshold.path;
    const base = this.values.get(thr);
    for (let i = 1; i <= 6; i++) { this.values.set(thr, formatAsDevice(-10 - i, 'db')); this.presetData.set(i, this.snapshot()); }
    this.values.set(thr, base);
    this.restore(this.presetData.get(1));
    this.t = 0;
    this.values.set(WIZARD.state, 'Inactive'); this.values.set(WIZARD.event, ''); this.values.set(WIZARD.choice, 'No');
  }

  /** Every value a preset holds (output mutes and meters are not part of a preset). */
  snapshot() {
    const snap = new Map();
    for (const [path, p] of this.params) if (p.kind !== 'meter' && p.kind !== 'action' && !/OutputMute/.test(path)) snap.set(path, this.values.get(path));
    return snap;
  }

  restore(snap) {
    for (const [path, v] of snap) if (this.values.get(path) !== v) { this.values.set(path, v); this.broadcast(path); }
  }

  initial(p) {
    if (p.kind === 'bool') return /Mute$/.test(p.path) ? 'Off' : (/GraphicEQ|Compressor|Limiter|ParametricEQ/.test(p.path) ? 'On' : 'Off');
    if (p.kind === 'enum') {
      if (/HPType|LPType/.test(p.path)) return 'LR 24';
      if (/QuickCurve/.test(p.path)) return 'Flat';
      return p.options[0];
    }
    if (p.kind === 'num') {
      const m = p.path.match(/Band_(\d)_(Frequency|HPFrequency|LPFrequency)/);
      const afs = p.path.match(/\\Afs\\SV\\Band_(\d+)_(Frequency|Gain|Q)$/);
      if (afs) {
        // A few notches as if a ring-out had found them; the rest unused.
        const set = { 12: [2500, -9, 60], 11: [630, -6, 40], 10: [1250, -12, 80], 9: [3150, -3, 50], 3: [4000, -6, 70] }[afs[1]];
        // Unused filters read "-" for all three, as on a real unit.
        if (!set) return '-';
        if (afs[2] === 'Frequency') return formatAsDevice(set[0], 'hz');
        if (afs[2] === 'Gain') return formatAsDevice(set[1], 'db');
        return String(set[2]);
      }
      if (m && m[2] === 'Frequency') return formatAsDevice([60, 120, 250, 500, 1000, 2500, 6000, 12000][m[1] - 1], 'hz');
      if (/Band_1_HPFrequency/.test(p.path)) return formatAsDevice(1800, 'hz');
      if (/Band_2_HPFrequency/.test(p.path)) return formatAsDevice(120, 'hz');
      if (/Band_2_LPFrequency/.test(p.path)) return formatAsDevice(1800, 'hz');
      if (/Band_3_LPFrequency|MonoSub_LPFrequency/.test(p.path)) return formatAsDevice(120, 'hz');
      if (/HPFrequency/.test(p.path)) return 'Out';
      if (/LPFrequency/.test(p.path)) return 'Out';
      if (p.unit === 'q') return '1.4';
      if (p.unit === 'slope') return '12.0';
      if (/Threshold/.test(p.path)) return formatAsDevice(-10, 'db');
      if (/Ratio/.test(p.path)) return formatAsDevice(4, 'ratio');
      if (p.unit === 'pct') return formatAsDevice(50, 'pct');
      if (/LiftTime/.test(p.path)) return formatAsDevice(300, 's');
      if (/MaxFixedFilters/.test(p.path)) return '6';
      if (/Signal Amplitude/.test(p.path)) return formatAsDevice(-20, 'db');
      return formatAsDevice(p.min <= 0 && p.max >= 0 ? 0 : p.min, p.unit);
    }
    return '';
  }

  /** Feed a request line; returns response lines. `session` tracks login + subscriptions. */
  handle(line, session) {
    const t = tokenize(line.trim());
    if (!t.length) return [];
    const [verb, rawPath] = t;
    if (verb === 'connect') {
      session.auth = t[2] === this.password;
      return [session.auth ? LOGIN_OK : LOGIN_FAIL];
    }
    if (verb === 'delay') return [];
    // Discovery queries over UDP are answered without login.
    if (!session.auth && !(session.udp && verb === 'get')) return ['error not logged in'];
    const path = rawPath ? norm(rawPath) : '';
    switch (verb) {
      case 'get':
      case 'asyncget': {
        if (path === MODULES.rta.bars) return [`get ${quote(rawPath)} ${quote(this.rta())}`];
        if (!this.values.has(path) && !this.params.has(path)) return [`error get ${quote(rawPath)} not found`];
        return [`get ${quote(rawPath)} ${quote(this.read(path, rawPath))}`];
      }
      case 'sub':
        session.subs.add(rawPath);
        if (this.params.get(path)?.kind === 'meter' || path === MODULES.rta.bars) return [];
        return [`subr ${quote(rawPath)} ${quote(this.read(path, rawPath))}`];
      case 'unsub':
        session.subs.delete(rawPath);
        return [];
      case 'set': {
        const value = t.slice(2).join(' ');
        const out = this.write(path, value, /\\%$/.test(rawPath));
        if (out === null) return [`error set ${quote(rawPath)}`];
        this.broadcast(path);
        return [];
      }
      case 'ls': {
        if (path === '\\\\Preset\\Crossover\\AT') {
          return [`ls ${quote(rawPath)}`, `\tNumBands : ${this.values.get(CROSSOVER_AT.numBands)}`, `\tMonoSub : ${this.values.get(CROSSOVER_AT.monoSub)}`, 'endls'];
        }
        if (path === '\\\\Preset') {
          // Child processing objects only; this simulated unit is set up with a stereo GEQ.
          const kids = new Set([...this.values.keys()].filter((k) => k.startsWith('\\\\Preset\\')).map((k) => k.split('\\')[3])
            .filter((k) => !/^(Left|Right)GEQ$/.test(k)));
          return [`ls ${quote(rawPath)}`, ...[...kids].map((k) => `\t${k} : `), 'endls'];
        }
        const prefix = path + '\\';
        const rows = [...this.values.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => `\t${k.slice(prefix.length)} : ${v}`);
        return [`ls ${quote(rawPath)}`, ...rows, 'endls'];
      }
      default:
        return [`error unknown command ${verb}`];
    }
  }

  read(path, rawPath) {
    const v = this.values.get(path) ?? '';
    if (/\\%$/.test(rawPath)) {
      const p = this.params.get(path);
      if (p && p.kind === 'num') {
        const n = parseNumber(v, p.unit);
        return `${(((n - p.min) / (p.max - p.min)) * 100).toFixed(1)}%`;
      }
    }
    return v;
  }

  write(path, value, percent) {
    // Like the real unit: AFS sets notch depths itself, a written depth is ignored.
    if (/\\Afs\\SV\\Band_\d+_Gain$/.test(path)) return this.values.get(path) ?? '-';
    const p = this.params.get(path);
    if (path === WIZARD.state || path === WIZARD.event) return this.wizardWrite(path, value);
    if (path === MODULES.presets.recall) { const n = parseInt(value, 10); if (!(n >= 1 && n <= 75)) return null; this.restore(this.presetData.get(n) || this.defaultPreset); this.values.set(DEVICE.currentPreset, value); this.values.set(DEVICE.presetModified, 'Unchanged'); this.broadcast(DEVICE.currentPreset); this.broadcast(DEVICE.presetModified); return value; }
    if (path === MODULES.presets.store) { const n = parseInt(value, 10); if (!(n >= 1 && n <= 75)) return null; this.presetData.set(n, this.snapshot()); this.values.set(DEVICE.currentPreset, value); this.values.set(DEVICE.presetModified, 'Unchanged'); this.broadcast(DEVICE.currentPreset); this.broadcast(DEVICE.presetModified); return value; }
    if (!p) { if (this.values.has(path)) { this.values.set(path, value); return value; } return null; }
    let stored = value;
    if (p.kind === 'num') {
      if (/^out$/i.test(value)) stored = 'Out';
      else {
        let n = percent ? p.min + (parseFloat(value) / 100) * (p.max - p.min) : parseNumber(value, p.unit);
        if (p.unit === 'ms' && !percent) n = parseFloat(value) * 1000; // device takes seconds
        if (!Number.isFinite(n) && n !== Infinity) return null;
        n = Math.min(p.max, Math.max(p.min, n));
        stored = formatAsDevice(n, p.unit);
      }
    } else if (p.kind === 'enum' && !p.options.includes(value)) return null;
    else if (p.kind === 'action') {
      // AFS clears: live = the slots below the fixed ones, all = every slot.
      const clr = path === MODULES.afs.clearAll.path ? 12 : path === MODULES.afs.clearLive.path ? 12 - (parseInt(this.values.get(MODULES.afs.fixed.path), 10) || 0) : 0;
      for (let i = 0; i < clr; i++) for (const k of ['freq', 'gain', 'q']) { const pa = MODULES.afs.filters[i][k].path; this.values.set(pa, '-'); this.broadcast(pa); }
      this.flash(path); return value;
    }
    this.values.set(path, stored);
    if (!/OutputMute|Meters/.test(path)) {
      this.values.set(DEVICE.presetModified, 'Changed');
      this.broadcast(DEVICE.presetModified);
    }
    return stored;
  }

  flash() {}

  /** Hook: set by the host to push subr lines to every session subscribed to a path. */
  broadcast(path) { this.onChange?.(path); }

  subrLinesFor(session, path) {
    const out = [];
    for (const s of session.subs) {
      if (norm(s) === path) out.push(`subr ${quote(s)} ${quote(this.read(path, s))}`);
    }
    return out;
  }

  /** Meter lines for one tick (≈10 Hz). */
  meterLines(session) {
    this.t += 0.1;
    this.afsRingTick();
    this.wizardTick();
    const out = [];
    const gen = this.values.get(MODULES.gen.mode.path);
    const base = gen && gen !== 'Off' ? parseNumber(this.values.get(MODULES.gen.level.path), 'db') : -18;
    for (const s of session.subs) {
      const path = norm(s);
      if (path === MODULES.rta.bars) { out.push(`subr ${quote(s)} ${quote(this.rta())}`); continue; }
      const p = this.params.get(path);
      if (p?.kind !== 'meter') continue;
      const ch = parseInt(path.match(/Channel_(\d)/)[1], 10);
      const mutedBand = /OutputMeters/.test(path) && this.values.get(sv('OutputGains', `${['High', 'High', 'Mid', 'Mid', 'Low', 'Low'][ch - 1]}${ch % 2 ? 'Left' : 'Right'}OutputMute`)) === 'On';
      const v = mutedBand ? -120 : base + 6 * Math.sin(this.t * 1.7 + ch) + 4 * Math.sin(this.t * 5.3 + ch * 2) - (ch > 4 ? -3 : 0);
      out.push(`subr ${quote(s)} ${quote(formatAsDevice(Math.max(-120, Math.min(0, v)), 'db'))}`);
    }
    return out;
  }

  // A stand-in for the unit's AFS wizard (see afs-wizard.js): states move on WizardEvent writes and
  // by themselves where the unit would (start-up, fixed filters full, completion).
  wizardWrite(path, value) {
    if (path === WIZARD.state) {
      if (value !== 'StartAFS' || this.values.get(WIZARD.state) !== 'Inactive') return this.values.get(WIZARD.state);
      this.wizardTo('StartAFS');
      return value;
    }
    const next = simAfsWizardNext(this.values.get(WIZARD.state), { event: value, choice: this.values.get(WIZARD.choice) });
    if (this.values.get(WIZARD.state) === 'PromptDefaultFilters' && value === 'Next' && this.values.get(WIZARD.choice) !== 'No') this.setAndBroadcast(MODULES.afs.fixed.path, '6');
    this.wizardTo(next);
    return value;
  }

  wizardTo(state) {
    const A = MODULES.afs;
    if (state === 'GainUp') { this.setAndBroadcast(A.enable.path, 'On'); this.setAndBroadcast(A.mode.path, 'Fixed'); }
    if (state === 'AFSResult') this.setAndBroadcast(A.mode.path, 'Live');
    this.wizAt = this.t;
    this.setAndBroadcast(WIZARD.state, state);
  }

  setAndBroadcast(path, v) { this.values.set(path, v); this.broadcast(path); }

  wizardTick() {
    const st = this.values.get(WIZARD.state);
    if (st === 'Inactive' || this.t - (this.wizAt ?? 0) < 1.5) return;
    const A = MODULES.afs;
    const fixedN = parseInt(this.values.get(A.fixed.path), 10) || 0;
    let full = true;
    for (let i = 12 - fixedN; i < 12; i++) if (!(parseNumber(this.values.get(A.filters[i].gain.path), 'db') < -0.05)) full = false;
    const next = simAfsWizardNext(st, { event: 'Tick', filtersFull: full });
    if (next !== st) this.wizardTo(next);
  }

  // Ring-out in the demo: while AFS is on in Fixed mode, "feedback" is caught every few seconds and
  // notched in the highest free fixed slot, at most 5 times per ring-out.
  afsRingTick() {
    const A = MODULES.afs;
    const ringing = this.values.get(A.enable.path) === 'On' && this.values.get(A.mode.path) === 'Fixed';
    if (!ringing) { this.ringN = 0; this.ringAt = this.t + 3; return; }
    if (this.t < (this.ringAt ?? 0) || (this.ringN || 0) >= 5) return;
    this.ringAt = this.t + 4; this.ringN = (this.ringN || 0) + 1;
    const fixedN = parseInt(this.values.get(A.fixed.path), 10) || 0;
    for (let i = 11; i >= 12 - fixedN; i--) {
      const f = A.filters[i];
      if (Number.isFinite(parseNumber(this.values.get(f.gain.path), 'db')) && parseNumber(this.values.get(f.gain.path), 'db') < -0.05) continue;
      const hz = [180, 315, 1600, 2240, 840][(this.ringN - 1) % 5];
      this.values.set(f.freq.path, formatAsDevice(hz, 'hz')); this.values.set(f.q.path, '60.0'); this.values.set(f.gain.path, formatAsDevice(-6 - 3 * (this.ringN % 3), 'db'));
      for (const k of ['freq', 'q', 'gain']) this.broadcast(f[k].path);
      return;
    }
  }

  // RTA bands in dB on the original app's +10 … −50 scale. With no measurement mic (generator off)
  // every band sits at the floor, which the app reports as "RTA not connected".
  rta() {
    const gen = this.values.get(MODULES.gen.mode.path);
    const off = parseNumber(this.values.get(MODULES.rta.offset.path), 'db') || 0;
    return GEQ_HZ.map((hz, i) => {
      if (gen !== 'Pink' && gen !== 'White') return '-50.0';
      let v = gen === 'White' ? -14 + 3 * Math.log2(hz / 1000) : -14 - 1.5 * Math.abs(Math.log2(hz / 400));
      v += off + 2.5 * Math.sin(this.t * 3 + i * 1.7) + 1.5 * Math.sin(this.t * 7.1 + i);
      return Math.max(-50, Math.min(10, v)).toFixed(1);
    }).join(' ');
  }
}

export function newSession(udp = false) { return { auth: false, subs: new Set(), udp }; }
export const helloLine = HELLO;

function quote(s) { return `"${s}"`; }
