// Audio format conversion helpers. Native Web Audio for WAV; ffmpeg.wasm (single-thread core, lazy-loaded
// from a CDN, no COOP/COEP headers needed) for every other format and for decoding formats the browser cannot.
const FF_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js";
const FF_WORKER_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/814.ffmpeg.js";
const CORE_BASE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";

export const FORMATS = {
  mp3:  { label: "MP3",         ext: "mp3",  mime: "audio/mpeg",  args: ["-c:a", "libmp3lame", "-q:a", "2"] },
  wav:  { label: "WAV",         ext: "wav",  mime: "audio/wav",   args: null },
  ogg:  { label: "OGG (Opus)",  ext: "ogg",  mime: "audio/ogg",   args: ["-c:a", "libopus", "-b:a", "96k", "-f", "ogg"] },
  m4a:  { label: "M4A (AAC)",   ext: "m4a",  mime: "audio/mp4",   args: ["-c:a", "aac", "-b:a", "128k", "-f", "ipod"] },
  flac: { label: "FLAC",        ext: "flac", mime: "audio/flac",  args: ["-c:a", "flac"] },
  webm: { label: "WEBM (Opus)", ext: "webm", mime: "audio/webm",  args: ["-c:a", "libopus", "-b:a", "96k", "-f", "webm"] },
};

let ffPromise = null, ffLog = [], chain = Promise.resolve();
export const stats = { loadSeconds: null };

function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("Could not load " + src)); document.head.appendChild(s); });
}
async function blobUrl(url, type) { const r = await fetch(url); if (!r.ok) throw new Error("Download failed (" + r.status + "): " + url); return URL.createObjectURL(new Blob([await r.blob()], { type })); }

export function getFFmpeg(onStatus = () => {}) {
  if (!ffPromise) {
    ffPromise = (async () => {
      const t0 = performance.now();
      onStatus("Loading audio converter (one-time, about 30 MB)...");
      if (!window.FFmpegWASM) await loadScript(FF_URL);
      const ff = new window.FFmpegWASM.FFmpeg();
      ff.on("log", ({ message }) => { ffLog.push(message); if (ffLog.length > 60) ffLog.shift(); });
      await ff.load({
        classWorkerURL: await blobUrl(FF_WORKER_URL, "text/javascript"),
        coreURL: await blobUrl(CORE_BASE + "/ffmpeg-core.js", "text/javascript"),
        wasmURL: await blobUrl(CORE_BASE + "/ffmpeg-core.wasm", "application/wasm"),
      });
      stats.loadSeconds = (performance.now() - t0) / 1000;
      return ff;
    })().catch((e) => { ffPromise = null; throw new Error("The audio converter could not be loaded (" + (e.message || e) + "). Check your connection and try again."); });
  }
  return ffPromise;
}

let jobId = 0;
// Run ffmpeg on a blob. Calls are serialised because the wasm instance has one virtual filesystem.
export function ffRun(inputBlob, inExt, args, outExt, onStatus = () => {}, timeoutMs = 180000) {
  const run = async () => {
    const ff = await getFFmpeg(onStatus);
    const id = ++jobId, inName = "in" + id + "." + (inExt || "bin"), outName = "out" + id + "." + outExt;
    ffLog = [];
    try {
      await ff.writeFile(inName, new Uint8Array(await inputBlob.arrayBuffer()));
      const code = await ff.exec(["-hide_banner", "-y", "-i", inName, ...args, outName], timeoutMs);
      if (code !== 0) throw Object.assign(new Error("ffmpeg exited with code " + code), { log: ffLog.slice(-8).join(" | ") });
      const data = await ff.readFile(outName);
      if (!data || !data.length) throw Object.assign(new Error("ffmpeg produced no output"), { log: ffLog.slice(-8).join(" | ") });
      return new Blob([data], { type: "application/octet-stream" });
    } finally {
      try { await ff.deleteFile(inName); } catch {} try { await ff.deleteFile(outName); } catch {}
    }
  };
  const p = chain.then(run, run); chain = p.catch(() => {}); return p;
}

// ---------- MP3 hygiene ----------
// edge-tts MP3s start with an encoder-info frame and can end in a partial frame. When several are joined (or
// silence frames are inserted between them) decoders lose sync and drop audio, so keep whole frames only.
const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
function frameLen(u8, p) {
  if (p + 4 > u8.length || u8[p] !== 0xff || (u8[p + 1] & 0xe0) !== 0xe0) return 0;
  const ver = (u8[p + 1] >> 3) & 3, layer = (u8[p + 1] >> 1) & 3, bi = u8[p + 2] >> 4, si = (u8[p + 2] >> 2) & 3, pad = (u8[p + 2] >> 1) & 1;
  if (layer !== 1 || ver === 1 || bi === 0 || bi === 15 || si === 3) return 0;
  const br = (ver === 3 ? BR1 : BR2)[bi] * 1000, sr = SR[ver][si];
  return Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
}
export async function cleanMp3(blob) {
  const u8 = new Uint8Array(await blob.arrayBuffer()); let p = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) p = 10 + ((u8[6] << 21) | (u8[7] << 14) | (u8[8] << 7) | u8[9]);
  let begin = -1, end = p, first = true;
  while (p < u8.length) {
    const n = frameLen(u8, p); if (!n || p + n > u8.length) break;
    const isInfo = first && /Xing|Info/.test(String.fromCharCode(...u8.subarray(p + 4, Math.min(p + 44, u8.length))));
    first = false;
    if (!isInfo) { if (begin < 0) begin = p; end = p + n; }
    p += n;
  }
  return begin < 0 ? blob : new Blob([u8.subarray(begin, end)], { type: "audio/mpeg" });
}

// ---------- native WAV ----------
export function wavFromChannels(channels, sr) {
  const n = channels[0].length, nc = channels.length, buf = new ArrayBuffer(44 + n * nc * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n * nc * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, nc, true); v.setUint32(24, sr, true); v.setUint32(28, sr * nc * 2, true);
  v.setUint16(32, nc * 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * nc * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) { const s = Math.max(-1, Math.min(1, channels[c][i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2; }
  return new Blob([buf], { type: "audio/wav" });
}
// Web Audio decode that never hangs: supports the old callback form (older iOS Safari) and gives up after 25 s
// (some Safari versions never call back for formats they cannot read), so callers can fall back to ffmpeg.wasm.
let sharedAC = null;
function audioCtx() {
  // iOS Safari allows only a few AudioContexts per page, so reuse one (decoding works even while it is suspended).
  if (!sharedAC || sharedAC.state === "closed") sharedAC = new (window.AudioContext || window.webkitAudioContext)();
  return sharedAC;
}
export async function decodeNative(blob, timeoutMs = 25000) {
  const buf = await blob.arrayBuffer();
  const ac = audioCtx();
  return await new Promise((res, rej) => {
    let done = false; const ok = (d) => { if (!done) { done = true; clearTimeout(t); res(d); } }, no = (e) => { if (!done) { done = true; clearTimeout(t); rej(e || new Error("decode failed")); } };
    const t = setTimeout(() => no(new Error("decode timed out")), timeoutMs);
    try { const p = ac.decodeAudioData(buf, ok, no); if (p && p.then) p.then(ok, no); } catch (e) { no(e); }
  });
}
// Decode any browser-readable blob to mono Float32 samples at sample rate sr.
export async function decodeToMono(blob, sr) {
  const d = await decodeNative(blob);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OAC(1, Math.max(1, Math.round(d.duration * sr)), sr);
  const src = off.createBufferSource(); src.buffer = d; src.connect(off.destination); src.start(0);
  const r = await off.startRendering();
  return r.getChannelData(0);
}
async function toWavNative(blob) {
  const d = await decodeNative(blob);
  return wavFromChannels(Array.from({ length: d.numberOfChannels }, (_, i) => d.getChannelData(i)), d.sampleRate);
}

// Convert any audio blob (browser-decodable or not) to the target format.
export async function convertAudio(blob, fmt, onStatus = () => {}) {
  const f = FORMATS[fmt]; if (!f) throw new Error("Unknown format " + fmt);
  if (f.args === null) {
    try { return new Blob([await toWavNative(blob)], { type: f.mime }); }
    catch { const out = await ffRun(blob, extOf(blob), ["-c:a", "pcm_s16le"], "wav", onStatus); return new Blob([out], { type: f.mime }); }
  }
  onStatus("Converting to " + f.label + "...");
  const out = await ffRun(blob, extOf(blob), ["-vn", ...f.args], f.ext, onStatus);
  return new Blob([out], { type: f.mime });
}
function extOf(blob) {
  const t = (blob.type || "").toLowerCase();
  if (t.includes("mpeg")) return "mp3"; if (t.includes("wav")) return "wav"; if (t.includes("ogg")) return "ogg"; if (t.includes("flac")) return "flac";
  if (t.includes("webm")) return "webm"; if (t.includes("mp4") || t.includes("aac")) return "m4a";
  return "wav";
}

// Decode arbitrary audio/video files to a mono WAV (used for voice-clone references).
export async function fileToMonoWav(file, { sampleRate = 24000, maxSeconds = 30, onStatus = () => {} } = {}) {
  const tm = /(webm|ogg|mp4|mpeg|wav|x-m4a|aac|flac)/.exec(file.type || "");
  const ext = ((file.name || "").includes(".") ? file.name.split(".").pop() : tm ? ({ mpeg: "mp3", "x-m4a": "m4a" }[tm[1]] || tm[1]) : "bin").toLowerCase();
  let method = "browser";
  try {
    const d = await decodeNative(file);
    if (d.length && d.duration > 0) return { blob: await resampleMono(d, sampleRate, maxSeconds), method };
  } catch { /* fall through to ffmpeg */ }
  method = "ffmpeg.wasm";
  if (file.size > 250 * 1024 * 1024) throw new Error("This file is larger than 250 MB. Please trim it or upload a shorter clip.");
  try {
    onStatus("Converting " + (ext ? ext.toUpperCase() + " " : "") + "file with the audio converter...");
    const out = await ffRun(file, ext || "bin", ["-vn", "-sn", "-dn", "-map", "0:a:0", "-t", String(maxSeconds), "-ac", "1", "-ar", String(sampleRate), "-c:a", "pcm_s16le"], "wav", onStatus);
    return { blob: new Blob([out], { type: "audio/wav" }), method };
  } catch (e) {
    const log = (e.log || "").toLowerCase();
    if (/matches no streams|does not contain any stream|stream map|invalid data found|no such file/.test(log) || /exited with code/.test(e.message || "")) {
      throw new Error("Could not read audio from this file. It may have no audio track, be damaged, or be in an unsupported format" + (ext ? " (." + ext + ")" : "") + ".");
    }
    throw e;
  }
}
async function resampleMono(decoded, sr, maxSeconds) {
  const keep = Math.min(decoded.duration, maxSeconds);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OAC(1, Math.max(1, Math.round(keep * sr)), sr);
  const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start(0);
  const r = await off.startRendering();
  return wavFromChannels([r.getChannelData(0)], sr);
}

// ---------- download-format picker ----------
// Adds a <select> before `anchor`. When a format other than the anchor's native one is chosen, a click on
// the anchor converts the audio in the browser and downloads the converted file.
export function attachFormatPicker(anchor, nativeFmt, baseName = "audio") {
  const wrap = document.createElement("span"); wrap.className = "fmtpick";
  const sel = document.createElement("select"); sel.className = "fmtsel"; sel.setAttribute("aria-label", "Download format");
  for (const [k, f] of Object.entries(FORMATS)) { const o = document.createElement("option"); o.value = k; o.textContent = f.label; sel.appendChild(o); }
  sel.value = nativeFmt;
  const msg = document.createElement("span"); msg.className = "fmtmsg"; msg.setAttribute("role", "status");
  wrap.append("Format: ", sel);
  anchor.before(wrap); anchor.after(msg);
  const label = () => { anchor.textContent = "Download " + FORMATS[sel.value].label.split(" ")[0]; };
  sel.addEventListener("change", label); label();
  anchor.addEventListener("click", async (ev) => {
    if (sel.value === nativeFmt) return; // plain download of the original file
    ev.preventDefault(); if (anchor.dataset.busy) return;
    anchor.dataset.busy = "1"; const f = FORMATS[sel.value];
    try {
      msg.textContent = "Converting..."; msg.className = "fmtmsg";
      const src = await (await fetch(anchor.href)).blob();
      const out = await convertAudio(src, sel.value, (m) => { msg.textContent = m; });
      const url = URL.createObjectURL(out);
      const a = document.createElement("a"); a.href = url; a.download = (anchor.download || baseName).replace(/\.[^.]+$/, "") + "." + f.ext;
      a.dataset.converted = f.ext; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      msg.textContent = "Saved " + f.label + " (" + (out.size / 1024).toFixed(0) + " KB)";
    } catch (e) { console.error(e); msg.textContent = "Conversion failed: " + (e.message || e); msg.className = "fmtmsg err"; }
    finally { delete anchor.dataset.busy; }
  });
  return sel;
}
