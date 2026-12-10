(function () {
'use strict';
const G = globalThis;

function MCORE(subtle) {
  const te = new TextEncoder(), MAGIC = 0x4D, HL = 16, MAXPFX = 10, WIN = 256;
  const kindId = k => k === 'video' ? 2 : 1;
  const hkey = (master, salt, sp, kind) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('P2P-MEDIA-FRAME-v3|' + sp + '|' + kind) }, master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const importMaster = raw => subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const ivOf = c => { const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(8, c); return iv; };
  const cat2 = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
  function sealer(master, sp, kind) {
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(8)), key = hkey(master, salt, sp, kind); let ctr = 0;
    return async (plain, pre) => {
      if (ctr >= 0xFFFFFFFF) throw new Error('counter exhausted');
      const n = Math.min(pre, plain.length), c = ctr++;
      const hdr = new Uint8Array(HL);
      hdr[0] = MAGIC; hdr[1] = sp; hdr[2] = kindId(kind); hdr[3] = n; hdr.set(salt, 4); new DataView(hdr.buffer).setUint32(12, c);
      const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: ivOf(c), additionalData: cat2(plain.subarray(0, n), hdr), tagLength: 128 }, await key, plain.subarray(n)));
      const out = new Uint8Array(n + ct.length + HL);
      out.set(plain.subarray(0, n)); out.set(ct, n); out.set(hdr, n + ct.length);
      return out;
    };
  }
  function opener(master, expSp, kind) {
    const ks = new Map();
    return async data => {
      if (data.length < HL + 16) return null;
      const hdr = data.slice(data.length - HL);
      if (hdr[0] !== MAGIC || hdr[1] !== expSp || hdr[2] !== kindId(kind)) return null;
      const n = hdr[3];
      if (kind === 'video' ? n > MAXPFX : n !== 0) return null;
      if (data.length < n + HL + 16) return null;
      const sid = Array.from(hdr.subarray(4, 12), x => x.toString(16).padStart(2, '0')).join('');
      const known = ks.get(sid), st = known || { key: hkey(master, hdr.slice(4, 12), expSp, kind), max: -1, seen: new Set() };
      if (!known && ks.size >= 8) return null;
      const c = new DataView(hdr.buffer).getUint32(12);
      if (c + WIN <= st.max || st.seen.has(c)) return null;
      let pt;
      try { pt = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ivOf(c), additionalData: cat2(data.subarray(0, n), hdr), tagLength: 128 }, await st.key, data.subarray(n, data.length - HL))); }
      catch { return null; }
      if (!known) ks.set(sid, st);
      st.seen.add(c);
      if (c > st.max) { st.max = c; if (st.seen.size > 2 * WIN) for (const x of st.seen) if (x + WIN <= st.max) st.seen.delete(x); }
      const out = new Uint8Array(n + pt.length); out.set(data.subarray(0, n)); out.set(pt, n);
      return out;
    };
  }
  return { importMaster, sealer, opener };
}

function MWORKER() {
  'use strict';
  const C = MCORE(self.crypto.subtle); let master = null, res; const ready = new Promise(r => { res = r; });
  self.onmessage = async e => {
    const d = e.data;
    if (d && d.t === 'key' && !master && d.media instanceof Uint8Array && d.media.length === 32) { master = await C.importMaster(d.media); res(); }
  };
  self.onrtctransform = e => {
    const tr = e.transformer, o = tr.options, send = o.op === 'send'; let proc = null, bad = 0;
    const ts = new TransformStream({
      async transform(frame, ctl) {
        await ready;
        try {
          if (!proc) proc = send ? C.sealer(master, o.sp, o.kind) : C.opener(master, o.sp, o.kind);
          const d = new Uint8Array(frame.data);
          const out = send ? await proc(d, o.kind === 'video' ? (frame.type === 'key' ? 10 : 3) : 0) : await proc(d);
          if (!out) { if (++bad === 1 || bad % 200 === 0) self.postMessage({ t: 'bad', op: o.op, kind: o.kind, n: bad }); return; }
          frame.data = out.buffer; ctl.enqueue(frame);
        } catch (err) { self.postMessage({ t: 'err', op: o.op, kind: o.kind, m: String(err && err.message) }); }
      }
    });
    tr.readable.pipeThrough(ts).pipeTo(tr.writable).catch(() => {});
  };
}

const ok = typeof G.RTCRtpScriptTransform === 'function' && typeof G.Worker === 'function' && typeof G.Blob === 'function' && !!(G.URL && G.URL.createObjectURL);
const SRC = 'const MCORE=' + MCORE.toString() + ';(' + MWORKER.toString() + ')();';

function open(s) {
  if (!ok || !s || !(s.media instanceof Uint8Array) || s.media.length !== 32) return null;
  const url = URL.createObjectURL(new Blob([SRC], { type: 'text/javascript' }));
  const w = new Worker(url); setTimeout(() => URL.revokeObjectURL(url), 10000);
  w.onmessage = e => { if (typeof G.dbg === 'function' && e.data) G.dbg('media ' + e.data.t, e.data.op, e.data.kind, e.data.n || e.data.m || ''); };
  w.onerror = () => { if (typeof G.dbg === 'function') G.dbg('media worker error'); };
  w.postMessage({ t: 'key', media: s.media.slice() });
  return { w, s, sp: s.sp, rp: s.rp };
}
function close(c) { if (c && c.w) { try { c.w.terminate(); } catch {} c.w = null; } }
function send(c, sender, kind) { sender.transform = new G.RTCRtpScriptTransform(c.w, { op: 'send', kind, sp: c.sp }); }
function recv(c, receiver, kind) { receiver.transform = new G.RTCRtpScriptTransform(c.w, { op: 'recv', kind, sp: c.rp }); }
function vp8(tc) {
  try {
    if (!tc || !tc.setCodecPreferences || !G.RTCRtpReceiver) return false;
    const keep = G.RTCRtpReceiver.getCapabilities('video').codecs.filter(c => /^video\/(VP8|rtx)$/i.test(c.mimeType));
    if (!keep.some(c => /VP8/i.test(c.mimeType))) return false;
    tc.setCodecPreferences(keep); return true;
  } catch { return false; }
}

async function selfTest() {
  try {
    const C = MCORE(G.crypto.subtle), raw = G.crypto.getRandomValues(new Uint8Array(32)), m = await C.importMaster(raw), m2 = await C.importMaster(G.crypto.getRandomValues(new Uint8Array(32)));
    const frame = G.crypto.getRandomValues(new Uint8Array(300)), eq = (a, b) => a && a.length === b.length && a.every((x, i) => x === b[i]);
    const s1 = C.sealer(m, 1, 'video'), o2 = C.opener(m, 1, 'video');
    const f1 = await s1(frame, 10), f2 = await s1(frame, 3);
    const back = await o2(f1);
    const roundtrip = eq(back, frame) && eq(f1.subarray(0, 10), frame.subarray(0, 10)) && !eq(f1.subarray(10, 40), frame.subarray(10, 40));
    const bad = f1.slice(); bad[40] ^= 1;
    const tamper = (await C.opener(m, 1, 'video')(bad)) === null;
    const replay = (await o2(f1)) === null && eq(await o2(f2), frame);
    const reflect = (await C.opener(m, 2, 'video')(f1)) === null;
    const wrongKey = (await C.opener(m2, 1, 'video')(f1)) === null;
    const kind = (await C.opener(m, 1, 'audio')(f1)) === null;
    const sa = C.sealer(m, 2, 'audio'), au = await sa(frame, 0), audio = eq(await C.opener(m, 2, 'audio')(au), frame) && !eq(au.subarray(0, 24), frame.subarray(0, 24));
    return roundtrip && tamper && replay && reflect && wrongKey && kind && audio;
  } catch { return false; }
}

G.MC = { ok, open, close, send, recv, vp8, selfTest, MCORE };
if (typeof module !== 'undefined') module.exports = G.MC;
})();
