// Transports. Browsers cannot open raw TCP/UDP sockets, so the web app talks to the PA2 through:
//  - BridgeTransport: a WebSocket to bridge/pa2-bridge.mjs on the laptop (relays TCP 19272 + UDP discovery)
//  - AndroidTransport: the native socket layer of the Android app (window.PA2Native)
//  - DemoTransport: an in-page simulated PA2, for trying the interface without hardware
//  - SerialTransport: the PA2's USB port through Web Serial (Chrome/Edge on a computer), no bridge needed
// All of them use the same small JSON message set; see PROTOCOL.md "Bridge messages".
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
      case 'discoverDone': this.emit('discoverDone'); break;
      case 'error': this.emit('error', m.msg); break;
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

// ---- USB ----
// Over USB the PA2 enumerates as a CDC serial port, "PA2 USB Device" (VID 0x1210, PID 0x0603): a COM
// port on Windows (dbx's PA2.inf), /dev/cu.usbmodem… on a Mac, /dev/ttyACM… on Linux. dbx only documents
// it for firmware updates; whether the unit's control console answers there is what this transport tests.
export const PA2_USB = { usbVendorId: 0x1210, usbProductId: 0x0603 };
export const USB_HOST = 'usb';
export const serialSupported = () => typeof navigator !== 'undefined' && 'serial' in navigator;

/** The PA2 ports this page may open without asking (granted earlier). */
// ?usbany lists every serial port in the picker, in case a unit reports other USB ids.
const anyPort = () => typeof location !== 'undefined' && new URLSearchParams(location.search).has('usbany');

export async function grantedUsbPorts() {
  if (!serialSupported()) return [];
  const ports = await navigator.serial.getPorts();
  return anyPort() ? ports : ports.filter((p) => p.getInfo().usbVendorId === PA2_USB.usbVendorId);
}

const latin1 = new TextDecoder('latin1');
const toBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff); // the PA2 speaks plain ASCII

export class SerialTransport extends BaseTransport {
  constructor() {
    super();
    this.kind = 'usb';
    this.gen = 0;
  }

  async open() {
    const gen = ++this.gen;
    const ask = !navigator.userActivation || navigator.userActivation.isActive; // still inside the click?
    try {
      await this.closing;
      let port = (await grantedUsbPorts())[0];
      if (!port) {
        // Browsers only show the device picker during a click. Without one (a retry, a page reload) keep
        // waiting: a PA2 this page was allowed before is found again as soon as it's plugged back in.
        if (!ask) { this.emit('closed', 'no PA2 on USB'); return; }
        try { port = await navigator.serial.requestPort(anyPort() ? {} : { filters: [PA2_USB, { usbVendorId: PA2_USB.usbVendorId }] }); }
        catch { this.emit('usbpick', 'cancelled'); this.emit('closed', 'no USB device chosen'); return; }
      }
      if (gen !== this.gen) return;
      await port.open({ baudRate: 115200, bufferSize: 65536 }); // CDC ignores the baud rate; the API needs one
      if (gen !== this.gen) { port.close().catch(() => {}); return; }
      // Some USB serial consoles only talk once the host raises DTR ("terminal ready").
      await port.setSignals?.({ dataTerminalReady: true, requestToSend: true }).catch(() => {});
      this.port = port;
      this.writer = port.writable.getWriter();
      this.isOpen = true;
      this.emit('open');
      this.writeRaw('\n'); // a console may only print its banner after a newline
      this.readLoop(port, gen);
    } catch (e) {
      if (gen !== this.gen) return;
      const busy = /already open|Failed to open/i.test(String(e?.message));
      this.emit('closed', busy ? 'the USB port is in use by another app or tab' : `USB: ${e?.message || e}`);
    }
  }

  async readLoop(port, gen) {
    let rest = '';
    let reason = 'USB unplugged';
    try {
      while (port.readable && gen === this.gen) {
        this.reader = port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            const parts = (rest + latin1.decode(value)).split(/\r?\n|\r/);
            rest = parts.pop();
            for (const l of parts) if (l.trim()) this.emit('line', l);
            // A prompt ("login: ", "# ") never ends its line: pass it on once the port goes quiet.
            clearTimeout(this.flushTimer);
            if (rest.trim()) this.flushTimer = setTimeout(() => { if (gen === this.gen && rest.trim()) this.emit('line', rest); rest = ''; }, 300);
          }
        } finally { this.reader.releaseLock(); this.reader = null; }
      }
      if (gen !== this.gen) reason = 'closed';
    } catch (e) { reason = `USB: ${e?.message || e}`; }
    if (gen === this.gen || reason === 'closed') this.finish(reason);
  }

  writeRaw(s) { this.writer?.write(toBytes(s)).catch(() => {}); }
  send(line) { if (this.isOpen) this.writeRaw(`${line}\n`); }

  async finish(reason) {
    if (!this.port) return;
    const port = this.port; this.port = null;
    this.isOpen = false;
    try { this.writer?.releaseLock(); } catch { /* pending write */ }
    this.writer = null;
    await port.close().catch(() => {});
    this.emit('closed', reason);
  }

  close() { this.closing = this.shut(); return this.closing; }

  async shut() {
    this.gen++;
    if (!this.port) return;
    try { await this.writer?.ready; await this.writer?.close(); } catch { /* unplugged */ }
    this.writer = null;
    try { await this.reader?.cancel(); } catch { /* already done */ }
    await this.finish('closed');
  }

  discover() {
    grantedUsbPorts().then((ports) => {
      if (ports.length) this.emit('device', { ip: USB_HOST, model: 'dbxDriveRackPA2', name: 'DriveRack PA2', usb: true });
      this.emit('discoverDone');
    }, () => this.emit('discoverDone'));
  }
}

/**
 * Network transport plus USB: open('usb') goes to the serial port, any other host to the network one.
 * Events from both reach the client, which never needs to know which link it is on.
 */
export class LinkTransport extends BaseTransport {
  constructor(net, usb) {
    super();
    this.net = net; this.usb = usb; this.active = net;
    const fwd = (src, type) => src.addEventListener(type, (e) => {
      if (['open', 'line', 'closed'].includes(type) && src !== this.active) return;
      this.emit(type, e.detail);
    });
    for (const type of ['open', 'line', 'closed', 'device', 'discoverDone', 'error', 'bridge']) fwd(net, type);
    for (const type of ['open', 'line', 'closed', 'error', 'usbpick']) fwd(usb, type);
  }
  get kind() { return this.net.kind; }
  get ws() { return this.net.ws; }
  get onUsb() { return this.active === this.usb; }
  open(host, port) {
    const next = host === USB_HOST ? this.usb : this.net;
    if (next !== this.active) this.active.close();
    this.active = next;
    next.open(host, port);
  }
  send(line) { this.active.send(line); }
  close() { this.active.close(); }
  discover() { this.net.discover(); }
}

/** Pick the transport for the environment the page runs in. */
export function detectTransport() {
  const params = new URLSearchParams(location.search);
  if (params.has('demo')) return new DemoTransport();
  if (window.PA2Native) return new AndroidTransport();
  const bridge = params.get('bridge')
    || (location.protocol.startsWith('http') && location.port === '19280' ? `ws://${location.host}/ws` : 'ws://localhost:19280/ws');
  const net = new BridgeTransport(bridge);
  return serialSupported() ? new LinkTransport(net, new SerialTransport()) : net;
}
