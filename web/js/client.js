// PA2 session client: handshake, subscriptions, write coalescing, keepalive and auto-reconnect.
// Transport-agnostic: any object with open(host, port) / send(line) / close() that emits
// 'open', 'line', 'closed' events works (WebSocket bridge, Android native, in-browser demo).
import { cmd, parseLine, PA2_PORT } from './codec.js';
import { DEVICE } from './catalog.js';

const KEEPALIVE_MS = 5000; // same poll interval as the original RemoteConnectionWatchDog
const DEAD_MS = 12000; // no traffic for this long = half-open socket, reconnect
const LOGIN_TIMEOUT_MS = 6000;
const SEND_INTERVAL_MS = 8; // pacing between lines so the unit's input buffer is never flooded
const WRITE_HOLD_MS = 600; // ignore device echoes for a path this long after a local write
const HELD_WRITE_MAX_AGE_MS = 30000; // offline writes older than this are dropped on reconnect
const LOG_MAX = 5000; // session log entries kept (keepalive and meter lines are counted, not kept, unless shown)

export class PA2Client extends EventTarget {
  constructor(transport) {
    super();
    this.t = transport;
    this.state = 'idle'; // idle | connecting | login | ready | reconnecting | failed
    this.values = new Map(); // path -> latest string value
    this.subs = new Map(); // path -> refcount
    this.pendingWrites = new Map(); // path -> value (coalesced, latest wins)
    this.writeHold = new Map(); // path -> timestamp of last local write
    this.queue = [];
    this.lastRx = 0;
    this.attempt = 0;
    this.wantOpen = false;
    this.log = []; // { t, dir: '<' | '>' | '!', line, kind: '' | 'push' | 'keep' | 'meter' }
    this.logKeepalive = false; this.logMeters = false; // also keep those lines in the log
    this.logStats = { keep: 0, keepLast: 0, meter: 0 };
    this.t.addEventListener('open', () => this.onOpen());
    this.t.addEventListener('line', (e) => this.onLine(e.detail));
    this.t.addEventListener('closed', (e) => this.onClosed(e.detail));
  }

  // ---- lifecycle ----
  connect(host, password = 'administrator', port = PA2_PORT) {
    this.host = host; this.port = port; this.password = password;
    this.wantOpen = true; this.attempt = 0;
    clearTimeout(this.byeTimer); this.closing = false; this.queue = [];
    this.openNow();
  }

  // Say goodbye before hanging up: drop every subscription, so the unit has stopped streaming
  // meters when the socket closes, then close once those lines (and any last write) are sent.
  disconnect() {
    this.wantOpen = false;
    clearTimeout(this.retryTimer); clearTimeout(this.loginTimer); clearTimeout(this.helloTimer); clearInterval(this.keepTimer);
    if (this.state === 'ready') {
      for (const [p, v] of this.pendingWrites) this.queue.push(cmd.set(p, v));
      for (const p of this.subs.keys()) this.queue.push(cmd.unsub(p));
    }
    this.pendingWrites.clear(); this.subs.clear();
    this.setState('idle');
    this.closing = true;
    this.pump();
    clearTimeout(this.byeTimer);
    this.byeTimer = setTimeout(() => this.hangUp(), 2000); // in case the queue never drains (background tab)
  }

  hangUp() { this.closing = false; clearTimeout(this.byeTimer); this.t.close(); }

  openNow() {
    clearTimeout(this.retryTimer);
    this.setState(this.attempt ? 'reconnecting' : 'connecting');
    this.helloSeen = false;
    this.loginSent = false;
    this.t.open(this.host, this.port);
    this.loginTimer = setTimeout(() => {
      if (this.state !== 'ready') { this.trace('!', 'login timed out'); this.t.close(); }
    }, LOGIN_TIMEOUT_MS + 4000);
  }

  onOpen() {
    this.lastRx = Date.now();
    this.setState('login');
    // Some firmware sends the HiQnet banner immediately, some only after a newline; log in either way.
    this.helloTimer = setTimeout(() => { if (!this.helloSeen) this.sendLogin(); }, 700);
  }

  sendLogin() {
    if (this.loginSent) return;
    this.loginSent = true;
    this.raw(cmd.login(this.password));
  }

  onClosed(reason) {
    this.stopTimers();
    if (this.state === 'failed') return;
    if (!this.wantOpen) { this.setState('idle'); return; }
    // Exponential backoff with jitter: 0.5s, 1s, 2s … capped at 8s. The original app gave up instead.
    const delay = Math.min(8000, 500 * 2 ** Math.min(this.attempt, 4)) + Math.random() * 250;
    this.attempt++;
    this.trace('!', `connection closed (${reason || 'no reason'}); retry in ${Math.round(delay)} ms`);
    this.setState('reconnecting');
    this.retryTimer = setTimeout(() => this.openNow(), delay);
  }

  stopTimers() {
    clearTimeout(this.loginTimer); clearTimeout(this.helloTimer);
    clearInterval(this.keepTimer); clearTimeout(this.pumpTimer);
    this.pumpTimer = null; this.queue = [];
  }

  setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }

  // ---- inbound ----
  onLine(line) {
    this.lastRx = Date.now();
    this.trace('<', line);
    const m = parseLine(line);
    if (!m) return;
    switch (m.kind) {
      case 'hello':
        this.helloSeen = true; clearTimeout(this.helloTimer);
        this.sendLogin();
        break;
      case 'login':
        if (m.ok) this.onReady();
        else { this.wantOpen = false; this.setState('failed'); this.dispatchEvent(new CustomEvent('authfail')); this.t.close(); }
        break;
      case 'value': this.applyValue(m.path, m.value); break;
      case 'ls': this.list = { path: m.path, items: {} }; break;
      case 'item': if (this.list) this.list.items[m.key] = m.value; break;
      case 'endls':
        if (this.list) { this.dispatchEvent(new CustomEvent('list', { detail: this.list })); this.list = null; }
        break;
      case 'error': this.dispatchEvent(new CustomEvent('deviceerror', { detail: m.text })); break;
      default: break;
    }
  }

  applyValue(rawPath, value) {
    const path = rawPath;
    const held = this.writeHold.get(path);
    if (held && Date.now() - held < WRITE_HOLD_MS && !this.isMeterish(path)) return; // don't let echoes fight a moving fader
    if (this.values.get(path) === value) return;
    this.values.set(path, value);
    this.dispatchEvent(new CustomEvent('value', { detail: { path, value } }));
  }

  isMeterish(path) { return /Meters|AllMeters/.test(path); }

  onReady() {
    clearTimeout(this.loginTimer);
    this.attempt = 0;
    this.setState('ready');
    for (const p of [DEVICE.model, DEVICE.name, DEVICE.version]) this.raw(cmd.get(p));
    // Restore every subscription the UI holds; values are re-sent by the device as subr lines.
    for (const p of this.subs.keys()) this.raw(cmd.sub(p));
    // Replay writes made while offline, but only fresh ones: an old one could undo a change
    // someone made on the unit's front panel in the meantime.
    for (const p of [...this.pendingWrites.keys()]) {
      if (Date.now() - (this.writeHold.get(p) || 0) > HELD_WRITE_MAX_AGE_MS) this.pendingWrites.delete(p);
      else this.writeHold.set(p, Date.now());
    }
    this.pump();
    this.keepTimer = setInterval(() => this.keepalive(), KEEPALIVE_MS);
  }

  keepalive() {
    if (this.state !== 'ready') return;
    if (Date.now() - this.lastRx > DEAD_MS) {
      this.trace('!', 'no response from unit; reconnecting');
      this.t.close();
      return;
    }
    this.raw(cmd.get(DEVICE.deviceName));
  }

  // ---- outbound ----
  raw(line) {
    this.queue.push(line);
    this.pump();
  }

  pump() {
    if (this.pumpTimer) return;
    const step = () => {
      this.pumpTimer = null;
      let line = this.queue.shift();
      if (line === undefined && this.pendingWrites.size && this.state === 'ready') {
        const [path, value] = this.pendingWrites.entries().next().value;
        this.pendingWrites.delete(path);
        line = cmd.set(path, value);
      }
      if (line === undefined) { if (this.closing) this.hangUp(); return; }
      this.trace('>', line);
      this.t.send(line);
      this.pumpTimer = setTimeout(step, SEND_INTERVAL_MS);
    };
    this.pumpTimer = setTimeout(step, 0);
  }

  /** Write a value. Rapid writes to the same path are coalesced: only the newest is sent. */
  set(path, value) {
    value = String(value);
    this.writeHold.set(path, Date.now());
    this.values.set(path, value);
    this.dispatchEvent(new CustomEvent('value', { detail: { path, value, local: true } }));
    this.pendingWrites.delete(path); // re-insert so it moves to the back of the coalescing map
    this.pendingWrites.set(path, value);
    // Offline: hold the write; onReady() sends it if it is recent enough.
    if (this.state !== 'ready') return false;
    this.pump();
    // Once the user lets go, read back what the unit actually stored (it clamps and quantises).
    this.readback ??= new Map();
    clearTimeout(this.readback.get(path));
    this.readback.set(path, setTimeout(() => { this.writeHold.delete(path); this.get(path); }, WRITE_HOLD_MS + 50));
    return true;
  }

  /** Fire a momentary action (e.g. AFS clear) without touching local state. */
  trigger(path, value = '1') { if (this.state === 'ready') this.raw(cmd.set(path, value)); }

  get(path) { if (this.state === 'ready') this.raw(cmd.get(path)); }

  ls(path) { if (this.state === 'ready') this.raw(cmd.ls(path)); }

  /** Reference-counted subscription. Returns an unsubscribe function. */
  subscribe(path) {
    const n = this.subs.get(path) || 0;
    this.subs.set(path, n + 1);
    if (n === 0 && this.state === 'ready') this.raw(cmd.sub(path));
    let done = false;
    return () => {
      if (done) return; done = true;
      const c = (this.subs.get(path) || 1) - 1;
      if (c <= 0) {
        this.subs.delete(path);
        if (this.state === 'ready') this.raw(cmd.unsub(path));
      } else this.subs.set(path, c);
    };
  }

  traceKind(dir, line) {
    if (dir === '!') return '';
    if (/Meters|AllMeters/.test(line)) return 'meter';
    if (line.includes(DEVICE.deviceName) && (line === cmd.get(DEVICE.deviceName) || /^get /.test(line))) return 'keep';
    if (dir === '<' && /^set /.test(line)) return 'push'; // the unit telling us about a change it (or someone else) made
    return '';
  }

  trace(dir, line) {
    const kind = this.traceKind(dir, line);
    if (kind === 'meter') { this.logStats.meter++; if (!this.logMeters) return; }
    if (kind === 'keep') {
      this.logStats.keep++; if (dir === '<') this.logStats.keepLast = Date.now();
      if (!this.logKeepalive) return;
    }
    const entry = { t: Date.now(), dir, line, kind };
    this.log.push(entry);
    if (this.log.length > LOG_MAX) this.log.splice(0, 500);
    this.dispatchEvent(new CustomEvent('trace', { detail: entry }));
  }
}
