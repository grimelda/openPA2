// Transports. Browsers cannot open raw TCP/UDP sockets, so the web app talks to the PA2 through:
//  - BridgeTransport: a WebSocket to bridge/pa2-bridge.mjs on the laptop (relays TCP 19272 + UDP discovery)
//  - AndroidTransport: the native socket layer of the Android app (window.PA2Native)
//  - DemoTransport: an in-page simulated PA2, for trying the interface without hardware
// All three use the same small JSON message set; see PROTOCOL.md "Bridge messages".
import { SimDevice, newSession, helloLine } from './sim-core.js';

class BaseTransport extends EventTarget {
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  handle(m) {
    switch (m.t) {
      case 'open': this.emit('open'); break;
      case 'line': this.emit('line', m.line); break;
      case 'lines': for (const l of m.lines) this.emit('line', l); break;
      case 'closed': this.emit('closed', m.reason); break;
      case 'device': this.emit('device', m); break;
      case 'discoverDone': this.emit('discoverDone', m); break;
      case 'error': this.emit('error', m.msg); break;
      case 'ftp': this.emit('ftp', m); break;
      case 'saved': this.emit('saved', m); break;
      default: break;
    }
  }
}

export class BridgeTransport extends BaseTransport {
  constructor(url) {
    super();
    this.kind = 'bridge';
    this.url = url;
    this.outbox = [];
    this.ensure();
  }

  ensure() {
    if (this.ws && this.ws.readyState <= 1) return;
    this.ws = new WebSocket(this.url);
    this.ws.onopen = () => { this.emit('bridge', true); for (const m of this.outbox.splice(0)) this.ws.send(m); };
    this.ws.onmessage = (e) => { try { this.handle(JSON.parse(e.data)); } catch { /* ignore malformed */ } };
    this.ws.onclose = () => {
      this.emit('bridge', false);
      if (this.tcpOpen) { this.tcpOpen = false; this.emit('closed', 'bridge connection lost'); }
      clearTimeout(this.rt);
      this.rt = setTimeout(() => this.ensure(), 2000);
    };
  }

  post(o) {
    const s = JSON.stringify(o);
    if (this.ws.readyState === 1) this.ws.send(s); else { this.outbox.push(s); this.ensure(); }
  }

  handle(m) {
    if (m.t === 'open') this.tcpOpen = true;
    if (m.t === 'closed') this.tcpOpen = false;
    super.handle(m);
  }

  open(host, port) { this.post({ t: 'connect', host, port }); }
  send(line) { this.post({ t: 'send', line }); }
  close() { this.post({ t: 'close' }); }
  discover() { this.post({ t: 'discover' }); }
}

export class AndroidTransport extends BaseTransport {
  constructor() {
    super();
    this.kind = 'android';
    window.PA2NativeEmit = (json) => { try { this.handle(JSON.parse(json)); } catch { /* ignore */ } };
  }
  post(o) { window.PA2Native.post(JSON.stringify(o)); }
  open(host, port) { this.post({ t: 'connect', host, port }); }
  send(line) { this.post({ t: 'send', line }); }
  close() { this.post({ t: 'close' }); }
  discover() { this.post({ t: 'discover' }); }
  /** One FTP LIST or RETR on the unit (port 21), as the official app does for preset files. */
  ftp(o) { return this.request('ftp', (id) => ({ t: 'ftp', id, ...o }), (m, id) => m.id === id, 20000); }
  /** Save a text file to Downloads; share opens the share sheet for it. */
  saveFile(name, text, share) { return this.request('saved', () => ({ t: 'saveFile', name, text, share }), (m) => m.name === name, 15000); }
  request(type, make, match, ms) {
    const id = `r${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const on = (e) => { if (match(e.detail, id)) { done(); resolve(e.detail); } };
      const t = setTimeout(() => { done(); resolve({ ok: false, error: 'no answer from the app' }); }, ms);
      const done = () => { clearTimeout(t); this.removeEventListener(type, on); };
      this.addEventListener(type, on);
      this.post(make(id));
    });
  }
}

export class DemoTransport extends BaseTransport {
  constructor() {
    super();
    this.kind = 'demo';
    this.dev = new SimDevice({ name: 'Demo PA2' });
    this.dev.onChange = (path) => this.isOpen && this.out(this.dev.subrLinesFor(this.session, path));
  }
  // Deliver replies in order after a small network-like delay (TCP never reorders lines).
  out(lines) {
    if (!lines.length) return;
    setTimeout(() => { for (const l of lines) if (this.isOpen) this.emit('line', l); }, 6);
  }
  open() {
    this.session = newSession();
    this.isOpen = true;
    setTimeout(() => { this.emit('open'); this.out([helloLine]); }, 250);
    clearInterval(this.meter);
    this.meter = setInterval(() => this.isOpen && this.out(this.dev.meterLines(this.session)), 100);
  }
  send(line) { if (this.isOpen) this.out(this.dev.handle(line, this.session)); }
  close() {
    if (!this.isOpen) return;
    this.isOpen = false; clearInterval(this.meter);
    setTimeout(() => this.emit('closed', 'closed'), 0);
  }
  discover() {
    setTimeout(() => this.emit('device', { ip: 'demo', model: 'dbxDriveRackPA2', name: 'Demo PA2', version: '1.2.0.1' }), 300);
    setTimeout(() => this.emit('discoverDone'), 1200);
  }
}

/** Pick the transport for the environment the page runs in. */
export function detectTransport() {
  const params = new URLSearchParams(location.search);
  if (params.has('demo')) return new DemoTransport();
  if (window.PA2Native) return new AndroidTransport();
  const bridge = params.get('bridge')
    || (location.protocol.startsWith('http') && location.port === '19280' ? `ws://${location.host}/ws` : 'ws://localhost:19280/ws');
  return new BridgeTransport(bridge);
}
