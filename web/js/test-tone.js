// A sine test tone from this device's audio output (Web Audio). Used to make the PA2's AFS place a
// notch where the user wants one: AFS can't be told to add a filter, but it notches any steady tone
// it hears as feedback. Fades in and out to avoid clicks; stops by itself after maxSeconds.

let ctx = null;
let osc = null; let amp = null; let stopTimer = 0;

const dbToAmp = (db) => 10 ** (db / 20);

export function toneRunning() { return !!osc; }

export function startTone(hz, levelDb, maxSeconds = 90, onAutoStop = null) {
  stopTone(true);
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) return false;
  ctx ||= new AC();
  ctx.resume?.();
  osc = ctx.createOscillator();
  amp = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = hz;
  amp.gain.setValueAtTime(0, ctx.currentTime);
  amp.gain.linearRampToValueAtTime(dbToAmp(levelDb), ctx.currentTime + 1.5);
  osc.connect(amp).connect(ctx.destination);
  osc.start();
  stopTimer = setTimeout(() => { stopTone(); onAutoStop?.(); }, maxSeconds * 1000);
  return true;
}

export function setTone(hz, levelDb) {
  if (!osc) return;
  if (hz) osc.frequency.setTargetAtTime(hz, ctx.currentTime, 0.05);
  if (levelDb !== undefined) amp.gain.setTargetAtTime(dbToAmp(levelDb), ctx.currentTime, 0.1);
}

export function stopTone(now = false) {
  clearTimeout(stopTimer);
  if (!osc) return;
  const o = osc; const a = amp;
  osc = null; amp = null;
  const t = ctx.currentTime;
  a.gain.cancelScheduledValues(t);
  a.gain.setValueAtTime(a.gain.value, t);
  a.gain.linearRampToValueAtTime(0, t + (now ? 0.02 : 0.3));
  o.stop(t + (now ? 0.03 : 0.35));
}
