// AFS notch tests: a one-page kit to find out, on the real unit, whether AFS notches can be placed
// without feedback. It answers three questions and writes everything into one report to send back:
//  1. Are the notches inside the preset files the official app copies over FTP (and can they be read)?
//  2. Does the unit accept a new depth on a notch AFS already placed, or a notch written the way the
//     unit itself reports one (depth "-6.0dB", then frequency, then Q)?
//  3. Does recalling a stored preset bring AFS notches back after Clear all?
import { MODULES, DEVICE } from '../catalog.js';
import { cmd, parseLine } from '../codec.js';
import { h, toast } from './widgets.js';
import { parsePreset, buildPreset, presetNotches, withNotches } from '../preset-file.js';

const A = MODULES.afs;
const P = MODULES.presets;
const FTP = { user: 'pa2ftp', pass: 'ftpadmin@123' }; // as used by the official app 1.1.4
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const samePath = (a, b) => a.replace(/^\\+/, '').toLowerCase() === b.replace(/^\\+/, '').toLowerCase();
const short = (p) => p.replace(/^\\+Preset\\Afs\\SV\\/, '');

export function afsTestView(scope) {
  const { client } = scope;
  const t = client.t;
  const canFtp = typeof t.ftp === 'function';
  const report = [];
  const out = h('pre', { class: 'log afs-test-out' });
  const say = (s) => { report.push(s); out.append(`${s}\n`); out.scrollTop = out.scrollHeight; };
  let busy = false; let backupSlot = 0; let snapA = null; let overwriteOk = 0;

  // ---- reading the unit's own answers (not our local copy of a value) ----
  function waitLine(pred, ms) {
    return new Promise((resolve) => {
      const on = (e) => { if (e.detail.dir === '<' && pred(e.detail.line)) { done(); resolve(e.detail.line); } };
      const timer = setTimeout(() => { done(); resolve(null); }, ms);
      const done = () => { clearTimeout(timer); client.removeEventListener('trace', on); };
      client.addEventListener('trace', on);
    });
  }
  async function ask(path, ms = 2500) {
    const p = waitLine((l) => { const m = parseLine(l); return m?.kind === 'value' && m.verb === 'get' && samePath(m.path, path); }, ms);
    client.raw(cmd.get(path));
    const l = await p;
    return l ? parseLine(l).value : '(no answer)';
  }
  async function write(path, value) {
    // Any echo of this path (setr / set / subr) within 1.5 s, then the value read back with get.
    const echo = waitLine((l) => { const m = parseLine(l); return m?.kind === 'value' && m.verb !== 'get' && samePath(m.path, path); }, 1500);
    client.raw(cmd.set(path, value));
    const e = await echo;
    say(`  set ${short(path)} "${value}" → echo: ${e ? e.replace(/^\S+ "[^"]*" ?/, '') : '(none)'}`);
  }
  async function listAfs() {
    const lines = [];
    const on = (e) => { if (e.detail.dir === '<') lines.push(e.detail.line); };
    client.addEventListener('trace', on);
    const end = waitLine((l) => /^endl[sc]/.test(l), 4000);
    client.raw(`ls "\\\\Preset\\Afs\\SV"`);
    await end;
    client.removeEventListener('trace', on);
    return lines;
  }
  async function bands() {
    const r = [];
    for (const f of A.filters) r.push({ n: f.n, gain: await ask(f.gain.path), freq: await ask(f.freq.path), q: await ask(f.q.path) });
    return r;
  }
  const bandText = (b) => b.map((x) => `  Band_${x.n}: ${x.freq} ${x.gain} Q ${x.q}`).join('\n');
  const used = (x) => /dB/.test(x.gain) && x.gain.trim() !== '-';

  // ---- the tests ----
  async function snapshot() {
    say('== Snapshot');
    const cur = await ask(DEVICE.currentPreset);
    say(`preset: ${cur} "${await ask(P.name(parseInt(cur, 10) || 1))}" · modified: ${await ask(DEVICE.presetModified)} · firmware ${await ask(DEVICE.version)}`);
    say(`AFS ${await ask(A.enable.path)} · mode ${await ask(A.mode.path)} · fixed ${await ask(A.fixed.path)} · content ${await ask(A.content.path)}`);
    snapA = await bands();
    say(bandText(snapA));
    say('ls \\\\Preset\\Afs\\SV:');
    for (const l of await listAfs()) say(`  ${l}`);
  }

  async function backup() {
    say(`== Back up: store the current preset in slot ${slotIn.value}`);
    const n = parseInt(slotIn.value, 10);
    if (!(n >= 1 && n <= P.count)) { say('  slot must be 1–75'); return false; }
    const was = await ask(P.name(n));
    say(`  slot ${n} was "${was}"`);
    if (!/^\s*$|^AFS test$|^\(empty\)$|^empty|^preset\s*\d+$|^user\s*\d+$/i.test(was) && overwriteOk !== n) {
      overwriteOk = n;
      say(`  ✗ slot ${n} holds “${was}”; not overwriting it. Pick an empty slot, or tap Back up again to overwrite it anyway.`);
      return false;
    }
    client.trigger(P.name(n), 'AFS test');
    client.trigger(P.store, String(n));
    await sleep(1200);
    const name = await ask(P.name(n));
    say(`  slot ${n} is now "${name}"`);
    if (name !== 'AFS test') { say('  ✗ the unit did not confirm the store; stopping before anything is cleared'); return false; }
    backupSlot = n;
    return true;
  }

  async function ftpGet(op, path) {
    const r = await t.ftp({ host: client.host, user: FTP.user, pass: FTP.pass, op, path });
    say(`  ftp ${op} ${path}: ${r.ok ? `ok, ${r.size} bytes` : `failed${r.error ? ` (${r.error})` : ''}`}`);
    if (r.log) say(r.log.trim().split('\n').map((l) => `    ${l}`).join('\n'));
    return r;
  }
  const bytesOf = (b64) => Uint8Array.from(atob(b64 || ''), (c) => c.charCodeAt(0));
  async function files() {
    say('== Preset files over FTP');
    if (!canFtp) { say('  FTP needs the Android app; skipped.'); return; }
    const names = new Set();
    for (const dir of ['/', '/presets']) {
      const r = await ftpGet('list', dir);
      const text = new TextDecoder('latin1').decode(bytesOf(r.data));
      if (text) say(text.trim().split(/\r?\n/).map((l) => `    | ${l}`).join('\n'));
      for (const l of text.split(/\r?\n/)) { const m = l.match(/(\S+\.preset)\s*$/i); if (m) names.add(`/presets/${m[1].replace(/^.*\//, '')}`); }
    }
    const cur = parseInt(await ask(DEVICE.currentPreset), 10);
    const want = [backupSlot, cur].filter((n) => n > 0);
    const pick = [...new Set(want.flatMap((n) => {
      const hit = [...names].filter((f) => new RegExp(`(^|[^0-9])0*${n}\\.preset$`, 'i').test(f));
      return hit.length ? hit : [`/presets/Preset_${n}.preset`];
    }))];
    for (const f of pick) {
      const r = await ftpGet('get', f);
      if (!r.ok) continue;
      const b = bytesOf(r.data);
      const text = new TextDecoder('latin1').decode(b);
      const afsHits = text.split(/\r?\n/).filter((l) => /afs|band_\d+_(gain|freq|q)/i.test(l)).slice(0, 80);
      say(`  ${f}: ${b.length} bytes, starts ${[...b.slice(0, 16)].map((x) => x.toString(16).padStart(2, '0')).join(' ')}`);
      if (afsHits.length) say(`  lines mentioning AFS:\n${afsHits.map((l) => `    ${l.slice(0, 200)}`).join('\n')}`);
      say(`  --- ${f} base64 start ---\n${r.data.replace(/(.{100})/g, '$1\n')}\n  --- ${f} base64 end ---`);
    }
  }

  async function recall() {
    say('== Clear all, then recall the backup');
    if (!backupSlot) { say('  needs the backup step first; skipped (nothing cleared)'); return; }
    client.trigger(A.clearAll.path, '1');
    await sleep(1500);
    const cleared = await bands();
    say(`  after Clear all: ${cleared.filter(used).length} in use`);
    client.trigger(P.recall, String(backupSlot));
    await sleep(3000);
    say(`  recalled slot ${backupSlot}: current preset ${await ask(DEVICE.currentPreset)}`);
    const back = await bands();
    say(bandText(back));
    const before = (snapA || []).filter(used).length;
    say(`  the PA2 is now on slot ${backupSlot} (the copy); recall your own preset when done`);
    say(`  ${back.filter(used).length} in use after recall (${before} before) ${back.filter(used).length && back.filter(used).length >= before ? '✓ notches come back with the preset' : '✗ notches did not come back'}`);
  }


  // Learned on the unit (2026-12-24): any Gain write empties the band (the unit answers "-"), even on a
  // notch AFS placed, so the old depth test is gone. Each band also has a FilterStatus SV
  // (Fixed / Cleared / …); this tries marking a band in use before giving it a depth.
  async function statusWrite() {
    say('== Direct write with FilterStatus');
    const b = snapA || await bands();
    const x = b.find((y) => !used(y));
    if (!x) { say('  no free band; skipped'); return; }
    const base = `\\\\Preset\\Afs\\SV\\Band_${x.n}_`;
    for (const order of [['FilterStatus:Fixed', 'Frequency:250Hz', 'Q:12.5', 'Gain:-6.0dB'], ['Frequency:250Hz', 'Q:12.5', 'Gain:-6.0dB', 'FilterStatus:Fixed']]) {
      say(`  order: ${order.join(', ')}`);
      for (const kv of order) { const [k, v] = kv.split(':'); await write(base + k, v); }
      await sleep(800);
      const g = await ask(`${base}Gain`);
      say(`  Band_${x.n} → ${await ask(`${base}Frequency`)} ${g} Q ${await ask(`${base}Q`)} status ${await ask(`${base}FilterStatus`)}  ${/dB/.test(g) ? '✓ KEPT' : '✗ not kept'}`);
      if (/dB/.test(g)) break;
    }
  }

  // ---- notches through the preset file ----
  let original = null; // the backup slot's file as downloaded, to put back
  const TEST_HZ = [100, 200, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2500, 4000];
  const TEST_DB = [-3, -4.5, -6, -7.5, -9, -10.5, -12, -15, -18, -2, -6, -6];
  const fileOf = (n) => `/presets/Preset_${n}.preset`;
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  async function slotReady() {
    const n = parseInt(slotIn.value, 10);
    if (!(n >= 1 && n <= P.count)) { say('  slot must be 1–75'); return 0; }
    const name = await ask(P.name(n));
    if (name !== 'AFS test') { say(`  slot ${n} is “${name}”, not “AFS test”: run Back up into it first (so it holds a copy of your preset)`); return 0; }
    return n;
  }
  async function presetNotchTest() {
    say('== 12 notches through the preset file');
    if (!canFtp) { say('  needs the Android app; skipped.'); return; }
    const n = await slotReady(); if (!n) return;
    const r = await ftpGet('get', fileOf(n));
    if (!r.ok) return;
    const bytes = bytesOf(r.data);
    original = { n, bytes };
    const p = parsePreset(bytes);
    const have = presetNotches(p);
    say(`  file for slot ${n} (“${p.name}”): ${p.recs.length} records, ${have.length} notches: ${have.map((x) => `${x.n}:${Math.round(x.freq)}Hz ${x.gain}dB`).join(', ')}`);
    const used = new Set(have.map((x) => x.n));
    const fill = [];
    for (let k = 1, j = 0; k <= 12; k++) if (!used.has(k)) { fill.push({ n: k, freq: TEST_HZ[j], gain: TEST_DB[j], q: 10, status: 1 }); j++; }
    const all = [...have, ...fill];
    const out = buildPreset(withNotches(p, all, { fixed: 12 }));
    say(`  writing ${all.length} notches (new: ${fill.map((x) => `${x.n}:${x.freq}Hz ${x.gain}dB`).join(', ')}), 12 fixed`);
    const up = await t.ftp({ host: client.host, user: FTP.user, pass: FTP.pass, op: 'put', path: fileOf(n), data: b64(out) });
    say(`  ftp put ${fileOf(n)}: ${up.ok ? `ok, ${up.size} bytes` : `failed${up.error ? ` (${up.error})` : ''}`}`);
    if (up.log) say(up.log.trim().split('\n').map((l) => `    ${l}`).join('\n'));
    if (!up.ok) return;
    const check = await t.ftp({ host: client.host, user: FTP.user, pass: FTP.pass, op: 'get', path: fileOf(n) });
    say(`  read back: ${check.ok && check.data === b64(out) ? 'same bytes ✓' : 'DIFFERENT'}`);
    client.trigger(P.recall, String(n));
    await sleep(3000);
    say(`  recalled slot ${n}: current preset ${await ask(DEVICE.currentPreset)}`);
    const got = await bands();
    for (const x of got) {
      const want = all.find((y) => y.n === x.n);
      say(`  Band_${x.n}: ${x.freq} ${x.gain} Q ${x.q} status ${await ask(`\\\\Preset\\Afs\\SV\\Band_${x.n}_FilterStatus`)}${want ? `   (wrote ${Math.round(want.freq)}Hz ${want.gain}dB Q ${want.q})` : ''}`);
    }
    say(`  NumFilters ${await ask('\\\\Preset\\Afs\\SV\\NumFilters')} · fixed ${await ask(A.fixed.path)}`);
    const n12 = got.filter(used2).length;
    say(n12 >= all.length ? `  ✓ all ${n12} notches loaded from the file` : `  ✗ ${n12} of ${all.length} in use after recall. If it shows the old 2, the unit may cache presets: power-cycle it, recall slot ${n} and run Snapshot.`);
    say('  Restore slot puts the original file back.');
  }
  const used2 = (x) => /dB/.test(x.gain) && x.gain.trim() !== '-';
  async function restore() {
    say('== Restore the backup slot file');
    if (!original) { say('  nothing to restore in this session'); return; }
    const up = await t.ftp({ host: client.host, user: FTP.user, pass: FTP.pass, op: 'put', path: fileOf(original.n), data: b64(original.bytes) });
    say(`  ftp put ${fileOf(original.n)}: ${up.ok ? 'ok' : `failed${up.error ? ` (${up.error})` : ''}`}`);
    if (up.ok) { client.trigger(P.recall, String(original.n)); await sleep(2500); say(`  recalled slot ${original.n}; ${(await bands()).filter(used2).length} notches in use`); }
  }

  const steps = [['Snapshot', snapshot], ['Direct write', statusWrite], ['12-notch preset', presetNotchTest]];
  const extra = [['Back up', backup], ['Restore slot', restore], ['Preset files', files], ['Clear + recall', recall]];
  async function run(list) {
    if (busy) return;
    if (client.state !== 'ready') { toast('Connect to the PA2 first.', 'warn'); return; }
    busy = true; render();
    try {
      for (const [name, fn] of list) {
        status.textContent = `Running: ${name}…`;
        if ((await fn()) === false) break;
      }
      say('== done');
    } catch (e) { say(`!! ${e.message}`); }
    busy = false; status.textContent = ''; render();
  }

  // ---- report ----
  const reportText = () => [
    `openPA2 AFS notch tests · ${new Date().toString()}`, '', ...report, '', '== Session log', ...client.log.map((e) => `${new Date(e.t).toTimeString().slice(0, 8)} ${e.dir} ${e.line}`),
  ].join('\n');
  const fname = () => `openpa2-afs-test-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.txt`;
  async function save(share) {
    const text = reportText();
    if (typeof t.saveFile === 'function') {
      const r = await t.saveFile(fname(), text, share);
      toast(r.ok ? `Saved to ${r.where}` : `Couldn’t save${r.error ? `: ${r.error}` : ''}`, r.ok ? '' : 'warn');
    } else {
      const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: fname() });
      a.click();
    }
  }

  const slotIn = h('input', { type: 'number', min: 1, max: P.count, value: 75, 'aria-label': 'Backup slot' });
  const slotName = h('span', { class: 'hint' });
  const showSlot = async () => { const n = parseInt(slotIn.value, 10); if (n >= 1 && n <= P.count && client.state === 'ready') slotName.textContent = `now: “${await ask(P.name(n))}”`; };
  slotIn.addEventListener('change', showSlot); setTimeout(showSlot, 300);
  const status = h('p', { class: 'afs-ring-found' });
  const btns = h('div', { class: 'row' });
  let armed = false;
  function render() {
    btns.replaceChildren(
      h('button', { class: `btn primary${armed ? ' danger' : ''}`, type: 'button', disabled: busy, onclick: () => {
        if (!armed) { armed = true; render(); setTimeout(() => { armed = false; render(); }, 4000); return; }
        armed = false; run(steps);
      } }, armed ? `Tap again: rewrites slot ${slotIn.value}’s file` : 'Run all tests'),
      ...[...steps, ...extra].map(([name, fn]) => h('button', { class: 'btn ghost small', type: 'button', disabled: busy, onclick: () => run([[name, fn]]) }, name)));
  }
  render();

  return h('section', { class: 'editor afs-test' },
    h('header', { class: 'ed-head' }, h('h2', {}, 'AFS notch tests'), h('div', { class: 'ed-tools' }, h('a', { class: 'btn ghost small', href: '#/afs' }, 'Back to AFS'))),
    h('p', {}, 'Round 2. Run all: read the AFS state; try writing a notch with its FilterStatus set; then download the backup slot’s preset file, add notches to all free bands at different depths, upload it, recall the slot and read back what the unit loaded. Restore slot puts the original file back. The backup slot must hold “AFS test” (use Back up first if it doesn’t).'),
    h('div', { class: 'row' }, h('label', { class: 'afs-num' }, 'Backup slot', slotIn), slotName),
    h('p', { class: 'hint' }, 'Back up overwrites the slot with the current preset, named “AFS test”: pick one you don’t need. Keep the system quiet; nothing here makes sound.'),
    btns, status, out,
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => save(true) }, 'Share report'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => save(false) }, 'Save to Downloads')),
    h('p', { class: 'hint' }, canFtp ? 'The report includes the full session log and the preset files (as text).' : 'In a browser the preset-file step is skipped; it needs the Android app.'));
}
