// PA2 preset files (/presets/Preset_N.preset on the unit's FTP server, as the official app copies them).
// Layout, worked out from a firmware 1.2.0.1 file: a 36-byte header (big-endian u32s; the last is the
// length of the text that follows), a comma-separated text section describing the signal chain, then
// u32 name length + name, u16 slot, u32 record count and the records. A record is
//   u16 state-variable index, u8 flag, u32 object id, u8 type, value
// with type 6 = float32, 1/0/3 = one byte, 4/5 = int32, 9 = u32 length + bytes. Big-endian throughout.
// Object 501 is AFS: SV 12 = NumFilters, and band N's Frequency, Gain, Q and FilterStatus
// (1 = Fixed) are SVs 20 + 10 (N - 1) … + 3. Only SVs that differ from their defaults are stored.

export const AFS_OBJ = 501;
export const AFS_SV = { maxTotal: 5, maxFixed: 6, numFilters: 12, band: (n) => 20 + 10 * (n - 1) };

export function parsePreset(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textLen = v.getUint32(32);
  let o = 36 + textLen;
  const nameLen = v.getUint32(o); o += 4;
  const name = new TextDecoder('latin1').decode(bytes.subarray(o, o + nameLen)); o += nameLen;
  const slot = v.getUint16(o); o += 2;
  const count = v.getUint32(o); o += 4;
  const countAt = o - 4;
  const recs = [];
  for (let i = 0; i < count; i++) {
    const start = o;
    const sv = v.getUint16(o); const flag = v.getUint8(o + 2); const obj = v.getUint32(o + 3); const type = v.getUint8(o + 7); o += 8;
    let value;
    if (type === 6) { value = v.getFloat32(o); o += 4; } else if (type === 0 || type === 1 || type === 3) { value = v.getUint8(o); o += 1; } else if (type === 4 || type === 5) { value = v.getInt32(o); o += 4; } else if (type === 9) { const l = v.getUint32(o); value = bytes.slice(o + 4, o + 4 + l); o += 4 + l; } else throw new Error(`unknown record type ${type} at byte ${start}`);
    recs.push({ sv, flag, obj, type, value, raw: bytes.subarray(start, o) });
  }
  if (o !== bytes.length) throw new Error(`parsed ${o} of ${bytes.length} bytes`);
  return { name, slot, recs, head: bytes.subarray(0, countAt) };
}

function encodeRec(r) {
  if (r.raw) return r.raw;
  const size = r.type === 6 || r.type === 4 || r.type === 5 ? 4 : 1;
  const b = new Uint8Array(8 + size); const v = new DataView(b.buffer);
  v.setUint16(0, r.sv); v.setUint8(2, r.flag ?? 1); v.setUint32(3, r.obj); v.setUint8(7, r.type);
  if (r.type === 6) v.setFloat32(8, r.value); else if (size === 4) v.setInt32(8, r.value); else v.setUint8(8, r.value);
  return b;
}

export function buildPreset(p) {
  const parts = [p.head, new Uint8Array(4), ...p.recs.map(encodeRec)];
  new DataView(parts[1].buffer).setUint32(0, p.recs.length);
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}

/** The AFS notches stored in a parsed preset: [{ n, freq, gain, q, status }]. */
export function presetNotches(p) {
  const get = (sv) => p.recs.find((r) => r.obj === AFS_OBJ && r.sv === sv)?.value;
  const out = [];
  for (let n = 1; n <= 12; n++) {
    const b = AFS_SV.band(n);
    if (get(b) !== undefined) out.push({ n, freq: get(b), gain: get(b + 1), q: get(b + 2), status: get(b + 3) });
  }
  return out;
}

/**
 * A copy of the preset with these AFS notches (replacing all stored ones), NumFilters set to match
 * and, when fixed is given, MaxFixedFilters too. notches: [{ n, freq, gain, q, status = 1 }].
 */
export function withNotches(p, notches, { fixed } = {}) {
  const isBandSv = (sv) => sv >= 20 && sv < 140;
  const at = p.recs.findIndex((r) => r.obj === AFS_OBJ);
  const keep = p.recs.filter((r) => !(r.obj === AFS_OBJ && (isBandSv(r.sv) || r.sv === AFS_SV.numFilters || (fixed !== undefined && r.sv === AFS_SV.maxFixed))));
  const afs = [];
  if (fixed !== undefined) afs.push({ sv: AFS_SV.maxFixed, obj: AFS_OBJ, type: 1, value: fixed });
  afs.push({ sv: AFS_SV.numFilters, obj: AFS_OBJ, type: 1, value: notches.length });
  for (const x of [...notches].sort((a, b) => a.n - b.n)) {
    const b = AFS_SV.band(x.n);
    afs.push({ sv: b, obj: AFS_OBJ, type: 6, value: x.freq }, { sv: b + 1, obj: AFS_OBJ, type: 6, value: x.gain },
      { sv: b + 2, obj: AFS_OBJ, type: 6, value: x.q }, { sv: b + 3, obj: AFS_OBJ, type: 1, value: x.status ?? 1 });
  }
  // Insert where the AFS records were, keeping the other AFS settings first (the unit's own order).
  const before = keep.slice(0, Math.max(0, at));
  const rest = keep.slice(Math.max(0, at));
  const afsOther = rest.filter((r) => r.obj === AFS_OBJ);
  const after = rest.filter((r) => r.obj !== AFS_OBJ);
  const merged = [...afsOther, ...afs].sort((a, b) => a.sv - b.sv);
  return { ...p, recs: [...before, ...merged, ...after] };
}
