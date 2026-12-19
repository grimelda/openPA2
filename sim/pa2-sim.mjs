#!/usr/bin/env node
// Simulated DriveRack PA2 on TCP+UDP 19272, for developing and testing without hardware.
//   node sim/pa2-sim.mjs [--port 19272] [--password administrator] [--name "Test PA2"] [--drop-every 60]
// --drop-every N closes each client connection after N seconds, to exercise reconnect handling.
import net from 'node:net';
import dgram from 'node:dgram';
import { SimDevice, newSession, helloLine } from '../web/js/sim-core.js';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const PORT = parseInt(opt('--port', '19272'), 10);
const dev = new SimDevice({ name: opt('--name', 'Test PA2'), password: opt('--password', 'administrator') });
const dropEvery = parseFloat(opt('--drop-every', '0'));
const sessions = new Set();

dev.onChange = (path) => {
  for (const s of sessions) for (const l of dev.subrLinesFor(s.session, path)) s.sock.write(l + '\n');
};

net.createServer((sock) => {
  const s = { sock, session: newSession() };
  sessions.add(s);
  console.log('client connected', sock.remoteAddress);
  sock.write(helloLine + '\n');
  let rest = '';
  sock.on('data', (d) => {
    const parts = (rest + d.toString('latin1')).split(/\r?\n/);
    rest = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      if (args.includes('--verbose')) console.log('<', line);
      for (const out of dev.handle(line, s.session)) sock.write(out + '\n');
    }
  });
  const meter = setInterval(() => { for (const l of dev.meterLines(s.session)) sock.write(l + '\n'); }, 100);
  const drop = dropEvery > 0 ? setTimeout(() => { console.log('dropping client (test)'); sock.destroy(); }, dropEvery * 1000) : null;
  const end = () => { clearInterval(meter); clearTimeout(drop); sessions.delete(s); };
  sock.on('close', end);
  sock.on('error', end);
}).listen(PORT, () => console.log(`simulated PA2 listening on TCP ${PORT}`));

const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('message', (msg, r) => {
  const session = newSession(true);
  for (const line of msg.toString('latin1').split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const out of dev.handle(line, session)) udp.send(out + '\n', r.port, r.address);
  }
});
udp.bind(PORT, () => console.log(`answering discovery on UDP ${PORT}`));
