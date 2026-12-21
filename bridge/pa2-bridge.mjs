#!/usr/bin/env node
// PA2 bridge: serves the web app and relays a WebSocket to the PA2's TCP port 19272,
// plus UDP broadcast discovery. Zero dependencies; Node 18+.
//
// The single-file download (openpa2.mjs, made by tools/build-standalone.mjs) is this file with the
// whole web app embedded, so it runs from anywhere and needs no internet.
//
//   node bridge/pa2-bridge.mjs                # http://localhost:19280, this computer only; opens the browser
//   node bridge/pa2-bridge.mjs --no-open      # don't open the browser
//   node bridge/pa2-bridge.mjs --lan          # also reachable from phones/tablets on the same network
//   node bridge/pa2-bridge.mjs --allow-origin https://example.org      # let another hosted copy use this bridge
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const PORT = parseInt(opt('--port', '19280'), 10);
const HOST = flag('--lan') ? '0.0.0.0' : '127.0.0.1';
const PA2_PORT = 19272;
// Replaced by tools/build-standalone.mjs with { '/path': base64 } of every file in web/.
const EMBEDDED = null;
const VERSION = 'dev';
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), opt('--web', '../web'));
const embedded = EMBEDDED && !args.includes('--web') ? new Map(Object.entries(EMBEDDED).map(([k, v]) => [k, Buffer.from(v, 'base64')])) : null;
// The project's hosted copy may use the bridge by default; add others with --allow-origin.
const extraOrigins = ['https://grimelda.github.io', ...args.flatMap((a, i) => (a === '--allow-origin' ? [args[i + 1]] : []))];
const verbose = flag('--verbose');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon' };

// ---------- static files ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const send = (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  };
  if (embedded) {
    // The single file hands out a copy of itself, so another laptop can grab it from this one.
    if (p === '/openpa2.mjs') { fs.readFile(fileURLToPath(import.meta.url), send); return; }
    const data = embedded.get(path.posix.normalize(p)); send(data ? null : 'missing', data); return;
  }
  const file = path.resolve(WEB, '.' + p);
  if (!file.startsWith(WEB)) { res.writeHead(403).end(); return; }
  fs.readFile(file, send);
});

// ---------- minimal RFC 6455 WebSocket ----------
function originAllowed(origin, host) {
  if (!origin || origin === 'null') return true; // file:// pages and non-browser clients
  try {
    const o = new URL(origin);
    if (['localhost', '127.0.0.1', '[::1]'].includes(o.hostname)) return true;
    if (o.host === host) return true;
    return extraOrigins.includes(origin);
  } catch { return false; }
}

server.on('upgrade', (req, sock) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws' || !req.headers['sec-websocket-key']) { sock.destroy(); return; }
  if (!originAllowed(req.headers.origin, req.headers.host)) {
    console.warn(`refused WebSocket from origin ${req.headers.origin} (start with --allow-origin ${req.headers.origin} to permit it)`);
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  new Session(sock);
});

function frame(op, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | op, len])
    : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255])
      : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, payload]);
}

class Session {
  constructor(ws) {
    this.ws = ws;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    this.tcp = null;
    this.alive = true;
    ws.on('data', (d) => this.onData(d));
    ws.on('close', () => this.end());
    ws.on('error', () => this.end());
    this.ping = setInterval(() => {
      if (!this.alive) { ws.destroy(); return; }
      this.alive = false; this.raw(0x9, Buffer.alloc(0));
    }, 15000);
  }

  raw(op, payload) { if (!this.ws.destroyed) this.ws.write(frame(op, payload)); }
  post(o) { this.raw(0x1, Buffer.from(JSON.stringify(o))); }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = this.buf[0] & 0x80; const op = this.buf[0] & 0x0f;
      const masked = this.buf[1] & 0x80; let len = this.buf[1] & 0x7f; let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { this.ws.destroy(); return; }
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const m = this.buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ m[i & 3])); }
      this.buf = this.buf.subarray(need);
      this.alive = true;
      if (op === 0x8) { this.raw(0x8, Buffer.alloc(0)); this.ws.end(); return; }
      if (op === 0x9) { this.raw(0xA, payload); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x0) {
        this.frag.push(payload);
        if (fin) { const text = Buffer.concat(this.frag).toString('utf8'); this.frag = []; this.onMessage(text); }
      }
    }
  }

  onMessage(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.t === 'connect') this.connectTcp(String(m.host), Number(m.port) || PA2_PORT);
    else if (m.t === 'send') {
      if (this.tcp && !this.tcp.destroyed) { if (verbose) console.log('>', m.line); this.tcp.write(String(m.line).replace(/[\r\n]/g, '') + '\n'); }
    } else if (m.t === 'close') this.closeTcp('closed by app');
    else if (m.t === 'discover') discover((dev) => this.post({ t: 'device', ...dev }), () => this.post({ t: 'discoverDone' }));
  }

  connectTcp(host, port) {
    this.closeTcp(null);
    const tcp = net.connect({ host, port });
    this.tcp = tcp;
    let rest = '';
    tcp.setNoDelay(true);
    tcp.setKeepAlive(true, 5000);
    tcp.setTimeout(6000, () => { if (tcp.connecting) tcp.destroy(new Error('connect timed out')); });
    tcp.on('connect', () => { tcp.setTimeout(0); console.log(`connected to PA2 at ${host}:${port}`); this.post({ t: 'open' }); });
    tcp.on('data', (d) => {
      if (this.tcp !== tcp) return; // hanging up: drain what the unit still sends, pass none of it on
      const parts = (rest + d.toString('latin1')).split(/\r?\n/);
      rest = parts.pop();
      if (rest.length > 1 << 20) rest = '';
      for (const line of parts) if (line) { if (verbose) console.log('<', line); this.post({ t: 'line', line }); }
    });
    const done = (why) => {
      if (this.tcp !== tcp) return;
      this.tcp = null;
      this.post({ t: 'closed', reason: why });
    };
    tcp.on('error', (e) => done(e.message));
    tcp.on('close', () => done('connection closed'));
  }

  // Hang up gently: send FIN and keep reading until the unit closes its side, rather than resetting
  // the connection under it. destroy() only if it hasn't closed within a couple of seconds.
  closeTcp(reason) {
    const t = this.tcp; this.tcp = null;
    if (!t) return;
    if (t.connecting) t.destroy();
    else { t.end(); setTimeout(() => t.destroy(), 2000).unref(); }
    if (reason) this.post({ t: 'closed', reason });
  }

  end() { clearInterval(this.ping); this.closeTcp(null); }
}

// ---------- discovery ----------
// Same exchange as the original app's DiscoveredDevicesProvider: UDP broadcast of three "get"
// queries to port 19272; each PA2 answers from its own address.
function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number); const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

function discover(onDevice, onDone) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const found = new Map();
  const queries = ['get \\\\Node\\AT\\Class_Name', 'get \\\\Node\\AT\\Instance_Name', 'get \\\\Node\\AT\\Software_Version'];
  sock.on('message', (msg, rinfo) => {
    for (const line of msg.toString('latin1').split(/\r?\n/)) {
      const m = line.match(/^(?:get|subr)\s+"?\\\\Node\\AT\\(Class_Name|Instance_Name|Software_Version)"?\s+"?([^"]*)"?/);
      if (!m) continue;
      const d = found.get(rinfo.address) || { ip: rinfo.address };
      d[{ Class_Name: 'model', Instance_Name: 'name', Software_Version: 'version' }[m[1]]] = m[2];
      found.set(rinfo.address, d);
      onDevice(d);
    }
  });
  sock.on('error', (e) => { console.warn('discovery:', e.message); });
  sock.bind(0, () => {
    sock.setBroadcast(true);
    const send = () => { for (const addr of broadcastAddresses()) for (const qy of queries) sock.send(qy + '\n', PA2_PORT, addr, () => {}); };
    send(); setTimeout(send, 700); setTimeout(send, 1600);
  });
  setTimeout(() => { try { sock.close(); } catch { /* closed */ } onDone(); }, 3000);
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use: is the bridge already running in another window?`);
  else console.error(e.message);
  process.exit(1);
});

// Open the app in the default browser, so starting the bridge is the only step.
function openBrowser(url) {
  const [cmd, a] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd, a, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* no browser: the URL is printed */ }
}

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`openPA2 ${VERSION === 'dev' ? '' : VERSION + ' '}bridge running: open ${url}`);
  if (!flag('--no-open')) openBrowser(url);
  if (HOST === '0.0.0.0') {
    const ips = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
    console.log('');
    console.log('  On an iPad, iPhone or Android tablet on the same Wi-Fi, open in the browser:');
    for (const ip of ips) console.log(`    http://${ip}:${PORT}`);
    // macOS answers to <computer name>.local over Bonjour, which survives the IP address changing.
    if (process.platform === 'darwin') console.log(`    http://${os.hostname().replace(/\.local$/, '')}.local:${PORT}`);
    if (!ips.length) console.log('    (no network address found: is this computer on Wi-Fi or Ethernet?)');
    console.log('  Type http:// in front, not https://. On a Mac, click Allow if asked whether node may accept incoming connections.');
    console.log('  Keep this window open while you use the app. Ctrl+C stops the bridge.');
  } else {
    console.log('  Works offline: the whole app is served from this computer. Keep this window open; Ctrl+C stops it.');
    console.log('  (add --lan to reach it from an iPad, phone or tablet on the same network)');
  }
});
