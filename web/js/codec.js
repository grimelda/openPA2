// PA2 line-protocol codec. See PROTOCOL.md.
// Pure functions, no DOM: shared by the web app, the Node bridge and the simulator.

export const PA2_PORT = 19272;
export const HELLO = 'HiQnet Console';
export const LOGIN_OK = 'connect logged in as administrator';
export const LOGIN_FAIL = 'error could not connect as administrator';

/** Split a protocol line into tokens, honouring "double quoted" strings. Backslashes are literal. */
export function tokenize(line) {
  const out = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && line[i] === ' ') i++;
    if (i >= n) break;
    if (line[i] === '"') {
      const end = line.indexOf('"', i + 1);
      if (end < 0) { out.push(line.slice(i + 1)); break; }
      out.push(line.slice(i + 1, end));
      i = end + 1;
    } else {
      let j = i;
      while (j < n && line[j] !== ' ') j++;
      out.push(line.slice(i, j));
      i = j;
    }
  }
  return out;
}

/** Quote a token for sending. Paths are always quoted (several contain spaces). */
export const q = (s) => `"${String(s).replace(/"/g, '')}"`;

/** Values are only quoted when they contain a space (e.g. "Low Shelf"). */
export const qv = (v) => {
  const s = String(v);
  return /\s/.test(s) || s === '' ? q(s) : s;
};

// ---- Path builders (mirror TCPAdaptor::SendRequest in the original app) ----
export const sv = (po, name) => `\\\\Preset\\${po}\\SV\\${name}`;
export const at = (po, name) => `\\\\Preset\\${po}\\AT\\${name}`;
export const node = (p) => `\\\\${p}`; // e.g. node('Node\\SV\\DeviceName')
export const storage = (name) => `\\\\Storage\\Presets\\SV\\${name}`;

export const cmd = {
  login: (pw) => `connect administrator ${q(pw)}`,
  get: (p) => `get ${q(p)}`,
  set: (p, v) => `set ${q(p)} ${qv(v)}`,
  sub: (p) => `sub ${q(p)}`,
  unsub: (p) => `unsub ${q(p)}`,
  ls: (p) => `ls ${q(p)}`,
};

/**
 * Parse one received line into a message object.
 * {kind:'hello'} | {kind:'login', ok} | {kind:'value', verb, path, value} |
 * {kind:'ls', path} | {kind:'endls'} | {kind:'item', key, value} | {kind:'error', text} | {kind:'other', text}
 */
export function parseLine(raw) {
  const line = raw.replace(/\r$/, '').trim();
  if (!line) return null;
  if (line === HELLO) return { kind: 'hello' };
  if (line.startsWith('connect logged in')) return { kind: 'login', ok: true };
  if (line.startsWith('error could not connect')) return { kind: 'login', ok: false };
  const t = tokenize(line);
  const verb = t[0];
  if (verb === 'error') return { kind: 'error', text: line.slice(6) };
  if (['get', 'subr', 'setr', 'set', 'asyncget'].includes(verb) && t.length >= 3) {
    return { kind: 'value', verb, path: t[1], value: t.slice(2).join(' ') };
  }
  if (verb === 'ls' && t.length === 2) return { kind: 'ls', path: t[1] };
  if (verb === 'endls' || verb === 'endlc') return { kind: 'endls' };
  const item = line.match(/^(.+?)\s+:\s*(.*)$/); // ls rows: "\tNumBands : 2" (trimmed above)
  if (item) return { kind: 'item', key: item[1], value: item[2] };
  return { kind: 'other', text: line };
}

// ---- Value parsing / formatting ----
const NUM = /(-?\d+(?:\.\d+)?)/;

/** Parse a device-formatted value ("-3.5dB", "1.25kHz", "4.0:1", "12.0ms", "50%") into a number in base units. */
export function parseNumber(str, unit) {
  if (str == null) return NaN;
  const s = String(str).trim();
  if (/^inf/i.test(s)) return Infinity;
  if (/^off$/i.test(s)) return unit === 'overeasy' ? 0 : NaN;
  const m = s.match(NUM);
  if (!m) return NaN;
  let v = parseFloat(m[1]);
  if (/kHz/i.test(s)) v *= 1000;
  // Delays: "12.00ms" or "0.0120s"/"0.0120 s" (seconds). A bare number is taken as ms.
  if (unit === 'ms' && !/ms/i.test(s) && /\d\s*s\b/i.test(s)) v *= 1000;
  return v;
}

/** Format a number for sending to the device, per control unit (matches the formats the device accepts). */
export function formatForDevice(v, unit) {
  switch (unit) {
    case 'hz': return v.toFixed(2);
    case 'ms': return (v / 1000).toFixed(4); // device takes seconds
    case 'ratio': return v === Infinity ? 'Inf:1' : `${v.toFixed(1)}:1`;
    case 'overeasy': return v <= 0 ? 'Off' : String(Math.round(v));
    case 'int': return String(Math.round(v));
    case 'q': return v.toFixed(1);
    default: return v.toFixed(1);
  }
}

/** Human display string. */
export function formatDisplay(v, unit) {
  if (!Number.isFinite(v)) return v === Infinity ? '∞ : 1' : '—';
  switch (unit) {
    case 'db': return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
    case 'hz': return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz` : `${v.toFixed(v < 100 ? 1 : 0)} Hz`;
    case 'ms': return `${v.toFixed(2)} ms`;
    case 'ratio': return `${v.toFixed(1)} : 1`;
    case 'pct': return `${Math.round(v)} %`;
    case 'q': return `Q ${v.toFixed(1)}`;
    case 'slope': return `${v.toFixed(1)} dB/oct`;
    case 'overeasy': return v <= 0 ? 'Off' : `${Math.round(v)}`;
    case 's': return v >= 60 ? `${Math.floor(v / 60)} min ${Math.round(v % 60)} s` : `${Math.round(v)} s`;
    default: return String(Math.round(v * 10) / 10);
  }
}

/** Device-style formatting, used by the simulator to answer like a real unit. */
export function formatAsDevice(v, unit) {
  switch (unit) {
    case 'db': return `${v.toFixed(1)}dB`;
    case 'hz': return v >= 1000 ? `${(v / 1000).toFixed(2)}kHz` : `${v.toFixed(1)}Hz`;
    case 'ms': return `${v.toFixed(2)}ms`;
    case 'ratio': return v === Infinity ? 'Inf:1' : `${v.toFixed(1)}:1`;
    case 'pct': return `${v.toFixed(1)}%`;
    case 'overeasy': return v <= 0 ? 'Off' : String(Math.round(v));
    case 's': return `${Math.round(v)}s`;
    default: return String(Math.round(v * 100) / 100);
  }
}

/** Split a byte/char stream into complete lines; keeps the trailing partial line. */
export class LineBuffer {
  constructor() { this.buf = ''; }
  push(chunk) {
    this.buf += chunk;
    if (this.buf.length > 1 << 20) this.buf = this.buf.slice(-65536); // guard against runaway input
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop();
    return parts.filter((l) => l.length);
  }
}
