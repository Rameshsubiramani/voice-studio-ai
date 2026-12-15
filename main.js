import { VOICES as KOKORO_VOICES } from "./voices.js";
import { initStory } from "./story.js";
import { initClone } from "./clone.js";
import { attachFormatPicker, cleanMp3 } from "./convert.js";

const $ = (id) => document.getElementById(id);
const SAMPLES = {
  "ta-IN": "வணக்கம்! இது வாய்ஸ் ஸ்டுடியோ ஏஐ. எழுத்தை இயற்கையான தமிழ் குரலாக மாற்றுகிறது.",
  "hi-IN": "नमस्ते! यह वॉइस स्टूडियो एआई है। यह लिखे हुए शब्दों को स्वाभाविक हिंदी आवाज़ में बदलता है।",
  "en-US": "Hello! This is Voice Studio AI. It turns your written text into natural sounding speech.",
};
const LANG_NAMES = new Intl.DisplayNames(["en"], { type: "language" });
const PREFERRED = ["ta-IN", "hi-IN", "en-IN", "en-US", "en-GB"];
const PREFERRED_VOICE = { "ta-IN": "ta-IN-PallaviNeural", "hi-IN": "hi-IN-SwaraNeural", "en-US": "en-US-AriaNeural", "en-IN": "en-IN-NeerjaNeural", "en-GB": "en-GB-SoniaNeural" };

let engine = "cloud";
let cloudVoices = [];
let busy = false;
let counter = 0;

function setStatus(msg, cls = "") { const s = $("status"); s.textContent = msg; s.className = cls; }
function setProgress(p) { const box = $("progress"); box.hidden = p == null; if (p != null) $("bar").style.width = Math.round(p * 100) + "%"; }
function setBusy(b) { busy = b; $("generate").disabled = b; }

function localeLabel(loc) {
  const [l, r] = loc.split("-");
  let region = r;
  try { region = new Intl.DisplayNames(["en"], { type: "region" }).of(r); } catch {}
  return `${LANG_NAMES.of(l)} (${region})`;
}

// ---------- Cloud voices ----------
async function loadCloudVoices() {
  cloudVoices = await (await fetch("./voices-cloud.json")).json();
  const locales = [...new Set(cloudVoices.map((v) => v[2]))];
  locales.sort((a, b) => {
    const ia = PREFERRED.indexOf(a), ib = PREFERRED.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return localeLabel(a).localeCompare(localeLabel(b));
  });
  const sel = $("lang");
  sel.innerHTML = "";
  for (const loc of locales) {
    const o = document.createElement("option");
    o.value = loc; o.textContent = localeLabel(loc);
    sel.appendChild(o);
  }
  sel.value = "ta-IN";
  fillVoices();
}
function fillVoices() {
  const loc = $("lang").value;
  const sel = $("voice");
  sel.innerHTML = "";
  const list = cloudVoices.filter((v) => v[2] === loc);
  list.sort((a, b) => (a[0] === PREFERRED_VOICE[loc] ? -1 : b[0] === PREFERRED_VOICE[loc] ? 1 : a[0].localeCompare(b[0])));
  for (const v of list) {
    const o = document.createElement("option");
    o.value = v[0];
    o.textContent = `${v[3].replace(/ - .*/, "")} (${v[1] === "F" ? "Female" : "Male"})`;
    sel.appendChild(o);
  }
}

function splitForCloud(text, max = 1200) {
  const parts = text.replace(/\r/g, "").split(/(?<=[.!?\u0964\u2026\n])\s*/u).filter((s) => s.trim());
  const out = []; let cur = "";
  for (let p of parts) {
    while (p.length > max) { // very long sentence: cut on spaces
      let cut = p.lastIndexOf(" ", max); if (cut < max / 2) cut = max;
      if (cur) { out.push(cur); cur = ""; }
      out.push(p.slice(0, cut)); p = p.slice(cut).trim();
    }
    if ((cur + " " + p).length > max) { out.push(cur); cur = p; } else cur = cur ? cur + " " + p : p;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

async function generateCloud(text) {
  const voice = $("voice").value;
  const rate = (+$("rate").value >= 0 ? "+" : "") + $("rate").value + "%";
  const pitch = (+$("pitch").value >= 0 ? "+" : "") + $("pitch").value + "Hz";
  const chunks = splitForCloud(text);
  if (chunks.length > 20) throw new Error("Text is too long (limit about 20,000 characters).");
  const blobs = [];
  for (let i = 0; i < chunks.length; i++) {
    setStatus(`Generating part ${i + 1} of ${chunks.length}...`);
    setProgress(i / chunks.length);
    let res, lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: chunks[i], voice, rate, pitch }) });
        if (res.ok) break;
        const j = await res.json().catch(() => ({}));
        lastErr = new Error(j.error || "Server error " + res.status);
        if (res.status < 500) break;
      } catch (e) { lastErr = e; }
      res = null;
    }
    if (!res || !res.ok) throw lastErr || new Error("Request failed");
    blobs.push(chunks.length > 1 ? await cleanMp3(await res.blob()) : await res.blob());
  }
  setProgress(1);
  const blob = new Blob(blobs, { type: "audio/mpeg" });
  const vname = $("voice").selectedOptions[0].textContent;
  addResult(blob, "mp3", `${vname} \u00b7 ${$("lang").selectedOptions[0].textContent}`, text);
}

// ---------- On-device Kokoro ----------
let worker = null, workerReady = null, pending = null;
function fillKokoroVoices() {
  const sel = $("kvoice"); sel.innerHTML = "";
  const entries = Object.entries(KOKORO_VOICES).filter(([, v]) => v.language.startsWith("en"));
  entries.sort((a, b) => (a[0] === "af_heart" ? -1 : b[0] === "af_heart" ? 1 : a[1].name.localeCompare(b[1].name)));
  for (const [id, v] of entries) {
    const o = document.createElement("option");
    o.value = id; o.textContent = `${v.name} (${v.gender}, ${v.language === "en-gb" ? "British" : "American"})`;
    sel.appendChild(o);
  }
}
function ensureWorker() {
  if (workerReady) return workerReady;
  workerReady = new Promise((resolve, reject) => {
    worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const files = {};
    worker.addEventListener("message", (e) => {
      const d = e.data;
      if (d.status === "loading_model_start") setStatus("Loading on-device model (" + (d.device === "webgpu" ? "WebGPU" : "CPU/WASM") + ")...");
      else if (d.status === "loading_model_progress") {
        const p = d.progress;
        if (p && p.file && typeof p.loaded === "number" && p.total) files[p.file] = p;
        const tot = Object.values(files).reduce((a, f) => a + f.total, 0), ld = Object.values(files).reduce((a, f) => a + f.loaded, 0);
        if (tot) { setProgress(ld / tot); setStatus(`Downloading model: ${(ld / 1e6).toFixed(0)} / ${(tot / 1e6).toFixed(0)} MB (first time only)`); }
      } else if (d.status === "loading_model_ready") { resolve(); }
      else if (d.status === "error") { workerReady = null; reject(new Error(d.error)); if (pending) pending.reject(new Error(d.error)); }
      else if (d.status === "chunk_count" && pending) pending.total = d.count;
      else if (d.status === "stream_audio_data" && pending) {
        pending.chunks.push(new Float32Array(d.audio));
        worker.postMessage({ type: "buffer_processed" });
        setProgress(pending.chunks.length / (pending.total || 1));
        setStatus(`Generating on your device: ${pending.chunks.length} / ${pending.total || "?"}`);
      } else if (d.status === "complete" && pending) { pending.resolve(pending.chunks); }
    });
    worker.addEventListener("error", (e) => { workerReady = null; const err = new Error(e.message || "Worker error"); reject(err); if (pending) pending.reject(err); });
  });
  return workerReady;
}
function wavFromFloat32(chunks, sr = 24000) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) { const s = Math.max(-1, Math.min(1, c[i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: "audio/wav" });
}
async function generateLocal(text) {
  await ensureWorker();
  setProgress(0); setStatus("Generating on your device...");
  const chunks = await new Promise((resolve, reject) => {
    pending = { chunks: [], total: 0, resolve, reject };
    worker.postMessage({ text, voice: $("kvoice").value });
  });
  pending = null;
  if (!chunks.length) throw new Error("No audio was produced.");
  setProgress(1);
  addResult(wavFromFloat32(chunks), "wav", "Kokoro \u00b7 " + $("kvoice").selectedOptions[0].textContent + " \u00b7 on-device", text);
}

// ---------- Results ----------
function addResult(blob, ext, label, text) {
  $("results-card").hidden = false;
  const url = URL.createObjectURL(blob);
  const li = document.createElement("li");
  const meta = document.createElement("div"); meta.className = "meta";
  const l = document.createElement("span"); l.textContent = label + " \u00b7 " + (blob.size / 1024).toFixed(0) + " KB";
  const a = document.createElement("a"); a.className = "dl"; a.href = url; a.download = `voice-studio-${++counter}.${ext}`; a.textContent = "Download " + ext.toUpperCase();
  a.dataset.testid = "download";
  meta.append(l, a);
  attachFormatPicker(a, ext, "voice-studio");
  const audio = document.createElement("audio"); audio.controls = true; audio.src = url; audio.preload = "metadata";
  const p = document.createElement("div"); p.className = "muted"; p.textContent = text.length > 90 ? text.slice(0, 90) + "..." : text;
  li.append(meta, audio, p);
  $("results").prepend(li);
  audio.addEventListener("loadedmetadata", () => { l.textContent = label + " \u00b7 " + audio.duration.toFixed(1) + " s \u00b7 " + (blob.size / 1024).toFixed(0) + " KB"; });
  audio.addEventListener("error", () => setStatus("The browser could not decode this audio.", "err"));
}

// ---------- Wiring ----------
function setEngine(e) {
  engine = e;
  document.querySelectorAll(".tab").forEach((t) => { const on = t.dataset.engine === e; t.classList.toggle("active", on); t.setAttribute("aria-selected", on); });
  $("std-panel").hidden = e === "story" || e === "clone";
  $("clone-panel").hidden = e !== "clone";
  $("story-panel").hidden = e !== "story";
  $("cloud-controls").hidden = e !== "cloud";
  $("local-controls").hidden = e !== "local";
  $("samples").hidden = e !== "cloud";
  setStatus("");
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => !busy && setEngine(t.dataset.engine)));
document.querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => {
  const loc = c.dataset.lang; $("text").value = SAMPLES[loc]; $("lang").value = loc; fillVoices(); updateCount();
}));
$("lang").addEventListener("change", fillVoices);
$("rate").addEventListener("input", () => { $("rate-val").textContent = (+$("rate").value >= 0 ? "+" : "") + $("rate").value + "%"; });
$("pitch").addEventListener("input", () => { $("pitch-val").textContent = (+$("pitch").value >= 0 ? "+" : "") + $("pitch").value + " Hz"; });
function updateCount() { $("count").textContent = $("text").value.length + " characters"; }
$("text").addEventListener("input", updateCount);

$("generate").addEventListener("click", async () => {
  const text = $("text").value.trim();
  if (!text) { setStatus("Please enter some text first.", "err"); return; }
  setBusy(true); setStatus("Starting..."); setProgress(0);
  try {
    if (engine === "cloud") await generateCloud(text); else await generateLocal(text);
    setStatus("Done. Press play or download below.", "ok");
  } catch (e) {
    console.error(e);
    setStatus("Error: " + (e.message || e), "err");
  } finally {
    setBusy(false);
    setTimeout(() => setProgress(null), 800);
  }
});

fillKokoroVoices();
initClone();
initStory().catch((e) => console.error("story init", e));
$("text").value = SAMPLES["ta-IN"];
updateCount();
loadCloudVoices().catch((e) => setStatus("Could not load voice list: " + e.message, "err"));
