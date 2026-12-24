// Runs the Android app's Discovery.java on this computer against a simulated unit on a loopback address,
// where broadcasts don't arrive. Skipped without a JDK, or where 127.0.0.77 can't be used (macOS).
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimDevice, newSession } from '../web/js/sim-core.js';

const skip = (why) => { console.log(`discovery tests skipped: ${why}`); process.exit(0); };
if (spawnSync('javac', ['-version']).status !== 0) skip('no JDK');

const dev = new SimDevice({ name: 'Quiet PA2' });
const udp = dgram.createSocket('udp4');
let asked = 0;
udp.on('message', (msg, r) => {
  asked++;
  for (const line of msg.toString('latin1').split('\n').filter(Boolean)) {
    for (const out of dev.handle(line, newSession(true))) udp.send(out + '\n', r.port, r.address);
  }
});
try { await new Promise((ok, no) => { udp.once('error', no); udp.bind(0, '127.0.0.77', ok); }); } catch (e) { skip(e.message); }

const dir = mkdtempSync(join(tmpdir(), 'pa2-discovery-'));
try {
  writeFileSync(join(dir, 'Main.java'), `package org.openpa2;
import java.net.*; import java.util.*;
public class Main {
  public static void main(String[] a) throws Exception {
    DatagramSocket s = new DatagramSocket(0, InetAddress.getByName("127.0.0.1"));
    new Discovery(Integer.parseInt(a[0]), (ip, k, v) -> System.out.println(ip + "|" + k + "|" + v))
      .run(Arrays.asList(new Discovery.Link(s, InetAddress.getByName("127.0.0.1"), Integer.parseInt(a[1]))), a.length > 2 ? a[2] : null);
  }
}`);
  const src = fileURLToPath(new URL('../android/app/src/main/java/org/openpa2/Discovery.java', import.meta.url));
  const c = spawnSync('javac', ['-d', dir, src, join(dir, 'Main.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const search = (...args) => new Promise((ok) => {
    let out = ''; asked = 0;
    const p = spawn('java', ['-cp', dir, 'org.openpa2.Main', String(udp.address().port), ...args]);
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => ok(out.trim().split('\n').filter(Boolean).sort()));
  });
  const check = (lines) => {
    assert.equal(lines.length, 3, `model, name and version once each, got: ${lines}`);
    assert.ok(lines.includes('127.0.0.77|name|Quiet PA2'));
    assert.ok(lines.some((l) => /\|model\|.*PA2/.test(l)) && lines.some((l) => /\|version\|/.test(l)));
  };
  check(await search('24'));
  console.log('✓ finds a unit that broadcasts don’t reach');
  check(await search('8'));
  console.log('✓ large networks: searches the /24 around the phone');
  check(await search('32', '127.0.0.77'));
  console.log('✓ asks the last used address directly');
  assert.deepEqual(await search('30'), []);
  assert.equal(asked, 0);
  console.log('✓ finds nothing outside the subnet');
} finally { udp.close(); rmSync(dir, { recursive: true, force: true }); }
