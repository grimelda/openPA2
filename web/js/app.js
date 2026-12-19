// App shell: connection screen, signal-flow strip, routing, status.
import { PA2Client } from './client.js';
import { detectTransport, DemoTransport } from './transports.js';
import { MODULES, FLOW, DEVICE, CROSSOVER_AT } from './catalog.js';
import { h, Scope } from './ui/widgets.js';
import * as V from './ui/views.js';

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem(`pa2.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`pa2.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};

const transport = detectTransport();
const client = new PA2Client(transport);
window.pa2 = client; // handy from the devtools console

// Device topology, read after login (crossover bands, mono sub, stereo/dual GEQ).
const cfg = {
  numBands: 3, monoSub: false, geq: 'stereo',
  get outputs() { return this.numBands >= 3 ? ['High', 'Mid', 'Low'] : this.numBands === 2 ? ['High', 'Low'] : ['High']; },
  xoBand(b) { return b === 'High' ? 'Band_1' : b === 'Mid' ? 'Band_2' : this.monoSub ? 'MonoSub' : 'Band_3'; },
};

let viewScope = null; let shellScope = null;

// ---------- connection screen ----------
function connectScreen(message) {
  const found = h('ul', { class: 'found', 'aria-live': 'polite' });
  const last = store.get('last', {});
  const ip = h('input', { id: 'ip', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '192.168.1.50', value: last.host || '' });
  const pw = h('input', { id: 'pw', type: 'password', autocomplete: 'current-password', value: store.get('pw', '') || 'administrator' });
  const remember = h('input', { id: 'rem', type: 'checkbox', checked: store.get('rememberPw', false) });
  const status = h('p', { class: 'status', role: 'status' }, message || '');
  const scanBtn = h('button', { class: 'btn', type: 'button', onclick: scan }, 'Search network');
  const bridgeNote = h('div', { class: 'bridge-note', hidden: true },
    h('p', {}, 'This page needs the PA2 bridge running on this computer, because browsers can’t open the PA2’s network port directly.'),
    h('pre', {}, 'node bridge/pa2-bridge.mjs'),
    h('p', {}, 'Then reload, or open ', h('a', { href: 'http://localhost:19280' }, 'localhost:19280'), '. To look around without a PA2, ', h('a', { href: '?demo' }, 'open the demo'), '.'));

  if (transport.kind === 'bridge') {
    const onB = (e) => { bridgeNote.hidden = e.detail; scanBtn.disabled = !e.detail; };
    transport.addEventListener('bridge', onB);
    setTimeout(() => { if (transport.ws?.readyState !== 1) { bridgeNote.hidden = false; scanBtn.disabled = true; } }, 1200);
  }

  function go(host) {
    if (!host) { status.textContent = 'Enter the PA2’s IP address. It’s under Utility → System Info on the unit.'; ip.focus(); return; }
    store.set('last', { host });
    store.set('rememberPw', remember.checked);
    store.set('pw', remember.checked ? pw.value : '');
    status.textContent = `Connecting to ${host}…`;
    client.connect(host, pw.value || 'administrator');
  }

  function scan() {
    found.replaceChildren();
    status.textContent = 'Searching…';
    scanBtn.disabled = true;
    const seen = new Map();
    const onDev = (e) => {
      const d = e.detail;
      if (d.model && !/PA2/i.test(d.model)) return;
      let li = seen.get(d.ip);
      if (!li) { li = h('li'); seen.set(d.ip, li); found.append(li); }
      li.replaceChildren(h('button', { class: 'device', type: 'button', onclick: () => { ip.value = d.ip; go(d.ip); } },
        h('strong', {}, d.name || 'DriveRack PA2'), h('span', {}, `${d.ip}${d.version ? `  ·  firmware ${d.version}` : ''}`)));
    };
    const onDone = () => {
      transport.removeEventListener('device', onDev); transport.removeEventListener('discoverDone', onDone);
      scanBtn.disabled = false;
      status.textContent = seen.size ? '' : 'No PA2 answered. Check that it is on the same network, or type its IP address.';
    };
    transport.addEventListener('device', onDev);
    transport.addEventListener('discoverDone', onDone);
    transport.discover();
  }

  const form = h('form', { class: 'connect', onsubmit: (e) => { e.preventDefault(); go(ip.value.trim()); } },
    h('div', { class: 'brand' }, h('div', { class: 'logo', 'aria-hidden': 'true' }), h('h1', {}, 'openPA2'), h('p', {}, 'For the dbx DriveRack PA2')),
    h('div', { class: 'scan' }, scanBtn, found),
    h('div', { class: 'manual' },
      h('label', { for: 'ip' }, 'IP address'), ip,
      h('label', { for: 'pw' }, 'Password'), pw,
      h('label', { class: 'check' }, remember, ' Remember password on this device'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Connect')),
    status, bridgeNote,
    transport.kind !== 'demo' ? h('p', { class: 'hint' }, 'No PA2 nearby? ', h('a', { href: '?demo' }, 'Open the demo'), ' to try the interface with a simulated unit.') : null);
  $('#app').replaceChildren(form);
  if (transport.kind === 'demo') { ip.value = 'demo'; }
  else if (transport.kind === 'android' || transport.ws?.readyState === 1) scan();
  else transport.addEventListener?.('bridge', (e) => { if (e.detail && !found.children.length && $('.connect')) scan(); }, { once: true });
}

// ---------- main shell ----------
function shell() {
  shellScope?.dispose();
  shellScope = new Scope(client);
  const s = shellScope;
  const name = h('span', { class: 'dev-name' }, store.get('last', {}).host || 'PA2');
  const preset = h('span', { class: 'preset-chip' });
  const pill = h('span', { class: 'conn', role: 'status' });
  s.sub(DEVICE.deviceName, (v) => { name.textContent = v; });
  let pNum = ''; let mod = false;
  const renderPreset = () => { preset.textContent = pNum ? `Preset ${pNum}${mod ? ' · edited' : ''}` : ''; };
  s.sub(DEVICE.currentPreset, (v) => { pNum = v; renderPreset(); });
  s.sub(DEVICE.presetModified, (v) => { mod = /chang|^1$|true/i.test(v); renderPreset(); });
  const renderConn = () => {
    const st = client.state;
    pill.dataset.state = st;
    pill.textContent = { ready: 'Connected', login: 'Logging in', connecting: 'Connecting', reconnecting: 'Reconnecting…', idle: 'Offline', failed: 'Login failed' }[st] || st;
  };
  s.on(client, 'state', renderConn); renderConn();

  const top = h('header', { class: 'topbar' },
    h('a', { class: 'home', href: '#/', 'aria-label': 'Signal flow' }, h('div', { class: 'logo sm', 'aria-hidden': 'true' })),
    h('div', { class: 'who' }, name, preset),
    h('nav', { class: 'tools' },
      h('a', { href: '#/presets' }, 'Presets'), h('a', { href: '#/rta' }, 'RTA'), h('a', { href: '#/log' }, 'Log'),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => { client.disconnect(); connectScreen(); } }, 'Disconnect')),
    pill);

  // Signal-flow strip: the PA2's processing chain left to right, each block lit when engaged.
  const flow = h('nav', { class: 'flow', 'aria-label': 'Signal flow' });
  const inputs = h('div', { class: 'fl-in' }, h('span', {}, 'Inputs'));
  flow.append(inputs);
  for (const b of FLOW) {
    const st = b.id === 'geq' && cfg.geq === 'dual' ? MODULES.geq.left.enable.path : b.state;
    const blk = h('a', { class: 'block', href: `#/${b.id}`, 'data-id': b.id }, h('span', { class: 'led', 'aria-hidden': 'true' }), h('span', { class: 'bl-name' }, b.label));
    if (st) s.sub(st, (v) => { const on = /^on$/i.test(v); blk.classList.toggle('on', on); blk.setAttribute('aria-label', `${b.label}, ${on ? 'on' : 'off'}`); });
    else blk.classList.add('on', 'static');
    flow.append(h('span', { class: 'wire', 'aria-hidden': 'true' }), blk);
  }
  const outs = h('div', { class: 'fl-outs' });
  for (const band of cfg.outputs) {
    const o = MODULES.outputs[band];
    const mk = (sec, label, p) => {
      const a = h('a', { class: 'block mini', href: `#/out/${band}/${sec}`, 'data-id': `out-${band}-${sec}` }, h('span', { class: 'led', 'aria-hidden': 'true' }), h('span', { class: 'bl-name' }, label));
      s.sub(p.path, (v) => a.classList.toggle('on', /^on$/i.test(v)));
      return a;
    };
    outs.append(h('div', { class: `fl-band band-${band.toLowerCase()}` },
      h('span', { class: 'band-name' }, cfg.monoSub && band === 'Low' ? 'Sub' : band),
      mk('peq', 'PEQ', o.peq.enable), mk('lim', 'Lim', o.lim.enable), mk('delay', 'Dly', o.delay.enable)));
  }
  flow.append(h('span', { class: 'wire split', 'aria-hidden': 'true' }), outs);

  const detail = h('main', { class: 'detail', id: 'detail', tabindex: '-1' });
  const rail = V.metersRail(s, cfg);
  const banner = h('div', { class: 'banner', role: 'alert', hidden: true });
  const renderBanner = () => {
    banner.hidden = client.state === 'ready';
    banner.textContent = client.state === 'reconnecting' ? 'Lost contact with the PA2. Reconnecting… your changes are held and sent when it’s back.' : client.state === 'failed' ? 'The PA2 rejected the password.' : 'Connecting…';
  };
  s.on(client, 'state', renderBanner); renderBanner();
  // Chain and meters share one compact deck under the top bar; the editor gets the full width below.
  $('#app').replaceChildren(h('div', { class: 'shell' }, top, banner, h('div', { class: 'deck' }, flow, rail), detail));
  // Pinned elements (the crossover graph on phones) sit just under the sticky top bar.
  const ro = new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${top.offsetHeight}px`));
  ro.observe(top); s.add(() => ro.disconnect());
  route();
}

// ---------- routing ----------
function route() {
  const detail = $('#detail');
  if (!detail) return;
  viewScope?.dispose();
  viewScope = new Scope(client);
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const id = parts[0] || store.get('lastView', 'geq');
  let view;
  try {
    switch (id) {
      case 'geq': view = V.geqView(viewScope, cfg); break;
      case 'autoeq': view = V.autoEqView(viewScope); break;
      case 'afs': view = V.afsView(viewScope); break;
      case 'sub': view = V.subView(viewScope); break;
      case 'comp': view = V.compView(viewScope); break;
      case 'indelay': view = V.inDelayView(viewScope); break;
      case 'xover': view = V.xoverView(viewScope, cfg); break;
      case 'out': view = V.outputView(viewScope, cfg.outputs.includes(parts[1]) ? parts[1] : 'High', parts[2] || 'peq'); break;
      case 'rta': view = V.rtaView(viewScope); break;
      case 'presets': view = V.presetsView(viewScope, { currentPath: DEVICE.currentPreset, modifiedPath: DEVICE.presetModified }); break;
      case 'log': view = V.logView(viewScope); break;
      default: view = V.geqView(viewScope, cfg);
    }
  } catch (err) {
    console.error(err);
    view = h('section', { class: 'editor' }, h('h2', {}, 'This view failed to load'), h('pre', {}, String(err.stack || err)));
  }
  if (!['log', 'presets'].includes(id)) store.set('lastView', location.hash.replace(/^#\/?/, '') || id);
  detail.replaceChildren(view);
  const key = id === 'out' ? `out-${parts[1]}-${parts[2] || 'peq'}` : id;
  document.querySelectorAll('.flow .block').forEach((b) => {
    const cur = b.dataset.id === key;
    b.classList.toggle('current', cur);
    if (cur) b.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  });
  document.querySelectorAll('.tools a').forEach((a) => a.classList.toggle('current', a.getAttribute('href') === `#/${id}`));
}
window.addEventListener('hashchange', route);

// ---------- topology discovery after login ----------
async function readTopology() {
  const wait = (match, ms = 2500) => new Promise((res) => {
    const l = (e) => { if (match(e.detail)) { client.removeEventListener('list', l); res(e.detail); } };
    client.addEventListener('list', l);
    setTimeout(() => { client.removeEventListener('list', l); res(null); }, ms);
  });
  const xoP = wait((l) => /Crossover\\AT/.test(l.path));
  client.ls(CROSSOVER_AT.numBands.replace(/\\NumBands$/, ''));
  const xo = await xoP;
  if (xo) {
    const nb = parseInt(xo.items.NumBands, 10);
    if (nb >= 1 && nb <= 3) cfg.numBands = nb;
    cfg.monoSub = xo.items.MonoSub === '1' || /^on|true$/i.test(xo.items.MonoSub || '');
  }
  const preP = wait((l) => /^\\\\Preset$/.test(l.path));
  client.ls('\\\\Preset');
  const pre = await preP;
  if (pre) cfg.geq = Object.keys(pre.items).some((k) => /^LeftGEQ/.test(k)) ? 'dual' : 'stereo';
}

let shown = false;
client.addEventListener('state', async (e) => {
  if (e.detail === 'ready') {
    await readTopology();
    if (!shown || !$('.shell')) { shown = true; shell(); } else route();
  }
  if (e.detail === 'idle' && !$('.connect')) { shown = false; }
});
client.addEventListener('authfail', () => { shown = false; connectScreen('The PA2 rejected that password. The default is “administrator”.'); });
transport.addEventListener('closed', (e) => {
  if (!shown && $('.connect')) { const st = $('.status'); if (st && client.state !== 'failed') st.textContent = `Couldn’t reach the PA2 (${e.detail || 'no answer'}). Retrying…`; }
});

// Keep the screen awake on Android while connected (the original app let the phone sleep mid-show).
if (window.PA2Native?.keepScreenOn) client.addEventListener('state', (e) => window.PA2Native.keepScreenOn(e.detail === 'ready'));

// When the tab/app comes back to the foreground, check the link right away instead of waiting for the watchdog.
document.addEventListener('visibilitychange', () => { if (!document.hidden && client.state === 'ready') client.get(DEVICE.deviceName); });

// ---------- boot ----------
if (transport instanceof DemoTransport) { connectScreen(); client.connect('demo', 'administrator'); }
else {
  connectScreen();
  const last = store.get('last', null);
  if (last?.host && store.get('autoconnect', true) && store.get('rememberPw', false)) client.connect(last.host, store.get('pw', '') || 'administrator');
}

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
