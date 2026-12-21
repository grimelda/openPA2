// USB link: PA2Client over SerialTransport, with a fake Web Serial port wired to the simulator.
// Covers chunked reads split mid-line, CRLF endings, unplug + replug, and a port that isn't the console.
import assert from 'node:assert/strict';
import { SimDevice, newSession, helloLine } from '../web/js/sim-core.js';

const latin1 = new TextDecoder('latin1');
const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

class FakePort {
  constructor({ console = true } = {}) { this.console = console; this.info = { usbVendorId: 0x1210, usbProductId: 0x0603 }; this.opened = false; this.connected = true; }
  getInfo() { return this.info; }
  async open() {
    if (this.opened) throw new Error('The port is already open.');
    if (!this.connected) throw new Error('Failed to open serial port.');
    this.opened = true;
    this.dev = this.dev || new SimDevice({ name: 'USB PA2' });
    this.session = newSession();
    let ctl;
    this.readable = new ReadableStream({ start: (c) => { ctl = c; } });
    this.ctl = ctl;
    let rest = '';
    this.writable = new WritableStream({
      write: (chunk) => {
        const parts = (rest + latin1.decode(chunk)).split('\n'); rest = parts.pop();
        for (const l of parts) {
          if (!this.console) { this.push('login: '); continue; }
          if (!l.trim()) { if (!this.session.hello) { this.session.hello = true; this.push(`${helloLine}\r\n`); } continue; }
          this.push(this.dev.handle(l, this.session).map((x) => `${x}\r\n`).join(''));
        }
      },
    });
  }
  // deliver in awkward 7-byte chunks so lines arrive split
  push(s) { for (let i = 0; i < s.length; i += 7) this.ctl?.enqueue(enc(s.slice(i, i + 7))); }
  unplug() { this.connected = false; this.ctl.error(new Error('The device has been lost.')); }
  async close() { this.opened = false; this.readable = null; this.writable = null; }
}

const ports = [];
let pickerCalls = 0;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  userActivation: { isActive: false },
  serial: {
    async getPorts() { return ports.filter((p) => p.connected); },
    async requestPort() { pickerCalls++; if (!ports.length) throw new Error('No port selected by the user.'); return ports[0]; },
  },
} });
globalThis.location = { search: '', protocol: 'https:', port: '' };

const { SerialTransport, LinkTransport, USB_HOST } = await import('../web/js/transports.js');
const { PA2Client } = await import('../web/js/client.js');
const { DEVICE } = await import('../web/js/catalog.js');

const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

// 1. No port allowed yet and no click: no picker, just a retryable close.
{
  const t = new SerialTransport();
  const reason = await new Promise((r) => { t.addEventListener('closed', (e) => r(e.detail)); t.open(); });
  assert.equal(reason, 'no PA2 on USB'); assert.equal(pickerCalls, 0);
}

// 2. Inside a click with nothing chosen: usbpick + close.
{
  navigator.userActivation.isActive = true;
  const t = new SerialTransport();
  let picked = null;
  t.addEventListener('usbpick', (e) => { picked = e.detail; });
  await new Promise((r) => { t.addEventListener('closed', r); t.open(); });
  assert.equal(picked, 'cancelled'); assert.equal(pickerCalls, 1);
  navigator.userActivation.isActive = false;
}

// 3. Full session through LinkTransport: login, read, write, unplug, replug.
{
  const port = new FakePort(); ports.push(port);
  const net = new EventTarget(); net.kind = 'bridge'; net.open = () => { throw new Error('network used'); }; net.close = () => {}; net.discover = () => {};
  const link = new LinkTransport(net, new SerialTransport());
  const c = new PA2Client(link);
  c.connect(USB_HOST);
  await until(() => c.state === 'ready');
  assert.ok(link.onUsb);
  await until(() => c.values.get(DEVICE.name) === 'USB PA2');
  c.set(DEVICE.deviceName, 'Renamed');
  await until(() => port.dev.values.get(DEVICE.deviceName) === 'Renamed');

  port.unplug();
  await until(() => c.state === 'reconnecting');
  await new Promise((r) => setTimeout(r, 700));
  port.connected = true; // plugged back in: found again without a click
  await until(() => c.state === 'ready', 15000);
  assert.equal(pickerCalls, 1);

  c.disconnect();
  await until(() => !port.opened);
  ports.length = 0;
}

// 4. A port that answers but isn't the control console: the client sees its text and never logs in.
{
  const port = new FakePort({ console: false }); ports.push(port);
  const c = new PA2Client(new SerialTransport());
  c.connect(USB_HOST);
  await until(() => c.log.some((l) => l === '< login: '), 3000);
  assert.notEqual(c.state, 'ready');
  c.disconnect();
  await until(() => !port.opened);
}

console.log('usb tests passed');
process.exit(0);
