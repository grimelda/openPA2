#!/usr/bin/env node
// Find out which way of hanging up makes the PA2's front panel stop responding.
// Zero dependencies, needs only Node 18+ and the PA2 on the network. Nothing on the unit is changed:
// it only logs in, subscribes to the meters (as the app does) and hangs up in the chosen way.
//
//   node pa2-hangup-test.mjs <PA2 IP> <style> [--password administrator] [--seconds 60]
//
// Styles:
//   clean    unsubscribe everything, then close gently (what the app does now)
//   abrupt   close while the meters are still streaming (what the app did before)
//   reset    reset the connection (TCP RST) while the meters are streaming
//   vanish   stop reading and never close, like a laptop going to sleep; held for --seconds (a minute or so, so the
//            unit's send buffer actually fills)
//
// Have music playing, open the RTA page on the PA2 if you like, run one style, then press a few
// buttons on the unit. The script also checks whether the unit still answers on the network.
import net from 'node:net';

const [host, style] = process.argv.slice(2);
const opt = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const password = opt('--password', 'administrator');
const seconds = Number(opt('--seconds', '60'));
const port = Number(opt('--port', '19272'));
if (!host || !['clean', 'abrupt', 'reset', 'vanish'].includes(style)) {
  console.log('usage: node pa2-hangup-test.mjs <PA2 IP> clean|abrupt|reset|vanish [--password administrator] [--seconds 60]');
  process.exit(1);
}

const sv = (po, name) => `\\\\Preset\\${po}\\SV\\${name}`;
const SUBS = [
  sv('InputMeters', 'Channel_1_Level'), sv('InputMeters', 'Channel_2_Level'),
  ...[1, 2, 3, 4, 5, 6].map((i) => sv('OutputMeters', `Channel_${i}_Level`)),
  sv('RTA', 'AllMeters'), '\\\\Node\\SV\\DeviceName',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Log in and resolve with the socket once the unit accepts the password.
function login() {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    let rest = ''; let sent = false; s.lines = 0;
    const timer = setTimeout(() => { s.destroy(); reject(new Error('no login reply within 6 s')); }, 6000);
    const send = () => { if (!sent) { sent = true; s.write(`connect administrator "${password}"\n`); } };
    s.on('connect', () => setTimeout(send, 700));
    s.on('data', (d) => {
      const parts = (rest + d.toString('latin1')).split(/\r?\n/); rest = parts.pop();
      for (const l of parts) {
        s.lines++;
        if (l === 'HiQnet Console') send();
        else if (l.startsWith('connect logged in')) { clearTimeout(timer); resolve(s); }
        else if (l.startsWith('error could not connect')) { clearTimeout(timer); s.destroy(); reject(new Error('wrong password')); }
      }
    });
    s.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

const s = await login();
console.log(`logged in to ${host}; subscribing to ${SUBS.length} meters for 5 s`);
for (const p of SUBS) { s.write(`sub "${p}"\n`); await sleep(10); }
await sleep(5000);
console.log(`received ${s.lines} lines; hanging up: ${style}`);

if (style === 'clean') {
  for (const p of SUBS) { s.write(`unsub "${p}"\n`); await sleep(10); }
  s.end();
  await new Promise((r) => { s.on('close', r); setTimeout(r, 2000); });
  s.destroy();
} else if (style === 'abrupt') s.destroy();
else if (style === 'reset') s.resetAndDestroy();
else {
  s.pause(); // stop reading: the unit's sends back up as they would to a sleeping laptop
  console.log(`not reading for ${seconds} s. Press buttons on the PA2 NOW: do they respond?`);
  await sleep(seconds * 1000);
  s.resetAndDestroy();
}

await sleep(3000);
try {
  const again = await login();
  again.end();
  console.log('the PA2 still answers on the network.');
} catch (e) {
  console.log(`the PA2 does NOT answer on the network any more (${e.message}).`);
}
console.log('Now press a few buttons on the PA2 and note whether they respond, together with the style you ran.');
process.exit(0);
