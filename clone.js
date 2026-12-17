import { fileToMonoWav, decodeToMono, wavFromChannels, attachFormatPicker } from "./convert.js";
// Voice Clone tab: reference sample + text -> speech in that voice.
// The browser talks directly to free public Hugging Face Spaces through the Gradio API, so the audio
// never passes through (or is stored on) this site's server, and quotas are per visitor, not shared.
const $ = (id) => document.getElementById(id);
const SR = 24000, MAX_REF_S = 12, MIN_SPEECH_S = 3, MAX_TEXT = 1500, CHUNK_CHARS = 220, PROVIDER_TIMEOUT_MS = 150000;

const INDIC = new Set(["ta", "hi", "te", "ml", "kn", "bn", "mr", "gu", "or"]);
// [code, menu name, OmniVoice language name, script regex]
const LANGS = [
  ["en", "English", "English", /[A-Za-z]/g], ["ta", "Tamil (தமிழ்)", "Tamil", /[\u0B80-\u0BFF]/g], ["hi", "Hindi (हिन्दी)", "Hindi", /[\u0900-\u097F]/g],
  ["te", "Telugu (తెలుగు)", "Telugu", /[\u0C00-\u0C7F]/g], ["ml", "Malayalam (മലയാളം)", "Malayalam", /[\u0D00-\u0D7F]/g], ["kn", "Kannada (ಕನ್ನಡ)", "Kannada", /[\u0C80-\u0CFF]/g],
  ["bn", "Bengali (বাংলা)", "Bengali", /[\u0980-\u09FF]/g], ["mr", "Marathi (मराठी)", "Marathi", /[\u0900-\u097F]/g], ["gu", "Gujarati (ગુજરાતી)", "Gujarati", /[\u0A80-\u0AFF]/g],
];
// Short scripts to read aloud while recording: the transcript is then known exactly, which the
// transcript-based engines (F5-TTS, IndicF5) need for a faithful clone.
const READ_SCRIPTS = {
  en: "Today I am recording my voice clearly in a quiet room. The quick brown fox jumps over the lazy dog, and the morning sun is warm and bright.",
  ta: "இன்று நான் என் குரலை அமைதியான அறையில் தெளிவாகப் பதிவு செய்கிறேன். தமிழ் ஒரு அழகான மற்றும் பழமையான மொழி. காலை வெயில் இதமாக இருக்கிறது.",
  hi: "आज मेरी आवाज़ एक शांत कमरे में साफ़ रिकॉर्ड हो रही है। हिंदी एक सुंदर भाषा है, और सुबह की धूप बहुत अच्छी लग रही है।",
  te: "ఈ రోజు నేను నా గొంతును నిశ్శబ్ద గదిలో స్పష్టంగా రికార్డ్ చేస్తున్నాను. తెలుగు ఒక అందమైన భాష.",
  ml: "ഇന്ന് ഞാൻ ശാന്തമായ ഒരു മുറിയിൽ എന്റെ ശബ്ദം വ്യക്തമായി റെക്കോർഡ് ചെയ്യുന്നു. മലയാളം മനോഹരമായ ഒരു ഭാഷയാണ്.",
  kn: "ಇಂದು ನಾನು ಶಾಂತವಾದ ಕೋಣೆಯಲ್ಲಿ ನನ್ನ ಧ್ವನಿಯನ್ನು ಸ್ಪಷ್ಟವಾಗಿ ರೆಕಾರ್ಡ್ ಮಾಡುತ್ತಿದ್ದೇನೆ. ಕನ್ನಡ ಒಂದು ಸುಂದರ ಭಾಷೆ.",
  bn: "আজ আমি একটি শান্ত ঘরে আমার কণ্ঠস্বর পরিষ্কারভাবে রেকর্ড করছি। বাংলা একটি সুন্দর ভাষা।",
  mr: "आज मी एका शांत खोलीत माझा आवाज स्पष्टपणे रेकॉर्ड करत आहे. मराठी ही एक सुंदर भाषा आहे.",
  gu: "આજે હું એક શાંત રૂમમાં મારો અવાજ સ્પષ્ટ રીતે રેકોર્ડ કરી રહ્યો છું. ગુજરાતી એક સુંદર ભાષા છે.",
};

// Engines. "langs" lists what each can speak: sending other languages to an English-only engine produces gibberish.
const PROVIDERS = {
  omni: { label: "OmniVoice (k2-fsa)", host: "https://k2-fsa-omnivoice.hf.space", api: "_clone_fn", needsRefText: false, langs: "all",
    data: (o) => [o.text, o.langName, o.ref, o.refText || "", "", 32, 2.0, true, 1.0, null, true, true] },
  indicf5: { label: "IndicF5 (AI4Bharat)", host: "https://ai4bharat-indicf5.hf.space", api: "synthesize_speech", needsRefText: true, langs: INDIC,
    data: (o) => [o.text, o.ref, o.refText] },
  chatterbox: { label: "Chatterbox (Resemble AI)", host: "https://resembleai-chatterbox.hf.space", api: "generate_tts_audio", needsRefText: false, langs: new Set(["en"]),
    data: (o) => [o.text, o.ref, 0.5, 0.8, 0, 0.5, false] },
  f5: { label: "F5-TTS (E2-F5-TTS)", host: "https://mrfakename-e2-f5-tts.hf.space", api: "predict", needsRefText: false, langs: new Set(["en"]),
    data: (o) => [o.ref, o.refText || "", o.text, false] },
  cbturbo: { label: "Chatterbox Turbo (Resemble AI)", host: "https://resembleai-chatterbox-turbo-demo.hf.space", api: "generate", needsRefText: false, langs: new Set(["en"]),
    data: (o) => [o.text, o.ref, 0.8, 0, 0, 0.95, 1000, 1.2, true] },
};
// Measured on 2026-12-17: English - Chatterbox/F5/OmniVoice all ~0.95 speaker similarity; Tamil - OmniVoice 0.956
// (no transcript needed) vs IndicF5 0.921 (needs the exact transcript), both with near-perfect intelligibility.
export function chainFor(lang, hasRefText) {
  const order = lang === "en" ? ["chatterbox", "omni", "f5", "cbturbo"] : ["omni", "indicf5"];
  return order.filter((k) => { const p = PROVIDERS[k]; return (p.langs === "all" || p.langs.has(lang)) && !(p.needsRefText && !hasRefText); });
}
export function detectLang(text) {
  let best = null, bestN = 0;
  for (const [code, , , re] of LANGS) { if (code === "mr") continue; const n = (text.match(re) || []).length; if (n > bestN) { best = code; bestN = n; } }
  return bestN >= 2 ? best : null;
}
// Split long text into chunks at sentence ends, then commas, then spaces.
export function splitText(text, max = CHUNK_CHARS) {
  const parts = text.replace(/\s+/g, " ").trim().match(/[^.!?।॥\n]+[.!?।॥]*["')\]]*\s*/g) || [text];
  const out = []; let cur = "";
  const push = (s) => { s = s.trim(); if (s) out.push(s); };
  for (let p of parts) {
    while (p.length > max) { // very long sentence: break at a comma or space
      let cut = Math.max(p.lastIndexOf(", ", max), p.lastIndexOf("، ", max)); if (cut < max * 0.4) cut = p.lastIndexOf(" ", max); if (cut < max * 0.4) cut = max;
      if (cur) { push(cur); cur = ""; } push(p.slice(0, cut + 1)); p = p.slice(cut + 1);
    }
    if ((cur + p).length > max) { push(cur); cur = p; } else cur += p;
  }
  push(cur); return out;
}

let ref = null; // { blob: 24 kHz mono 16-bit WAV, seconds, cut, label, fromScript }
let refUrl = null, outUrl = null, busy = false, recorder = null, recTimer = null, pcmRec = null, wakeLock = null;

const status = (m, c = "") => { const s = $("c-status"); s.textContent = m; s.className = c; };
const log = (m) => { const li = document.createElement("li"); li.textContent = m; $("c-log").prepend(li); };
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// ---------- reference clean-up: silence trim, pause shortening, best <=12 s window, peak normalisation ----------
export function cleanReference(input, sr = SR) {
  const x = Float32Array.from(input);
  // DC removal + gentle 70 Hz high-pass (rumble, handling noise)
  const a = Math.exp(-2 * Math.PI * 70 / sr); let py = 0, px = 0;
  for (let i = 0; i < x.length; i++) { const y = a * (py + x[i] - px); px = x[i]; py = y; x[i] = y; }
  const F = Math.round(0.02 * sr), nF = Math.floor(x.length / F);
  if (nF < 10) throw new Error("The sample is too short. Use about 6-12 s of clear speech.");
  const rms = new Float32Array(nF);
  for (let f = 0; f < nF; f++) { let s = 0; for (let i = f * F; i < (f + 1) * F; i++) s += x[i] * x[i]; rms[f] = Math.sqrt(s / F); }
  const sorted = Array.from(rms).sort((p, q) => p - q), floor = sorted[Math.floor(nF * 0.1)], top = sorted[Math.floor(nF * 0.95)];
  if (top < 0.002) throw new Error("The sample is silent or almost silent. Check the microphone and record again.");
  const thr = Math.max(floor * 2.5, top * 0.06, 0.0015);
  const sp = Array.from(rms, (v) => v > thr);
  for (let f = 0, gap = 0; f < nF; f++) { if (sp[f]) { if (gap > 0 && gap <= 8) for (let g = f - gap; g < f; g++) sp[g] = true; gap = 0; } else gap++; } // fill gaps < 160 ms
  const first = sp.indexOf(true), last = sp.lastIndexOf(true);
  if (first < 0) throw new Error("No speech found in the sample. Record again closer to the microphone.");
  // keep speech, shorten pauses longer than 0.6 s to 0.35 s, add 0.15 s padding at both ends
  const keep = []; const pad = 8, maxPause = 30, keepPause = 18;
  let f = Math.max(0, first - pad); const end = Math.min(nF - 1, last + pad);
  while (f <= end) {
    if (!sp[f] && f > first && f < last) { let g = f; while (g <= end && !sp[g]) g++; const len = g - f; const take = len > maxPause ? keepPause : len; for (let k = 0; k < take; k++) keep.push(f + Math.floor((k * len) / take)); f = g; }
    else { keep.push(f); f++; }
  }
  let speechFrames = keep.filter((k) => sp[k]).length;
  if (speechFrames * 0.02 < MIN_SPEECH_S) throw new Error("Only " + (speechFrames * 0.02).toFixed(1) + " s of speech found. Use about 6-12 s of clear speech.");
  // cut to <= MAX_REF_S at a pause if possible
  const maxF = Math.round(MAX_REF_S / 0.02); let cut = false, n = keep.length;
  if (n > maxF) {
    cut = true; n = maxF;
    for (let k = maxF - 1; k > maxF * 0.5; k--) if (!sp[keep[k]] && !sp[keep[k - 1]] && !sp[keep[k - 2]]) { n = k; break; }
  }
  const outArr = new Float32Array(n * F);
  for (let k = 0; k < n; k++) outArr.set(x.subarray(keep[k] * F, keep[k] * F + F), k * F);
  // short fades at both ends, then peak-normalise to -1 dBFS (gain capped at +20 dB so noise is not blown up)
  const fade = Math.round(0.01 * sr); for (let i = 0; i < fade && i < outArr.length; i++) { const g = i / fade; outArr[i] *= g; outArr[outArr.length - 1 - i] *= g; }
  let peak = 0, clip = 0; for (let i = 0; i < outArr.length; i++) { const v = Math.abs(outArr[i]); if (v > peak) peak = v; if (v > 0.985) clip++; }
  const gain = Math.min(0.89 / Math.max(peak, 1e-6), 10); for (let i = 0; i < outArr.length; i++) outArr[i] *= gain;
  speechFrames = 0; for (let k = 0; k < n; k++) if (sp[keep[k]]) speechFrames++;
  const warnings = [];
  if (top < 0.02) warnings.push("The recording was very quiet; it was boosted, but a closer microphone gives a better clone.");
  if (clip / outArr.length > 0.002) warnings.push("The sample is clipping (too loud); move the microphone a little further away.");
  if (floor > top * 0.25) warnings.push("There is a lot of background noise; a quieter room gives a better clone.");
  return { x: outArr, seconds: outArr.length / sr, speechSeconds: speechFrames * 0.02, originalSeconds: x.length / sr, cut, warnings };
}

async function setReference(blobOrFile, label, fromScript = false) {
  try {
    status("Preparing sample...");
    const conv = await fileToMonoWav(blobOrFile, { sampleRate: SR, maxSeconds: 120, onStatus: (m) => status(m) });
    let samples;
    try { samples = await decodeToMono(conv.blob, SR); } catch { throw new Error("Could not read audio from this file."); }
    const c = cleanReference(samples, SR);
    ref = { blob: wavFromChannels([c.x], SR), seconds: c.seconds, cut: c.cut, label, fromScript, speechSeconds: c.speechSeconds };
    if (refUrl) URL.revokeObjectURL(refUrl);
    refUrl = URL.createObjectURL(ref.blob);
    $("c-ref-audio").src = refUrl; $("c-ref-wrap").hidden = false;
    const info = $("c-ref-info");
    info.dataset.decoder = conv.method; info.dataset.seconds = c.seconds.toFixed(2); info.dataset.original = c.originalSeconds.toFixed(2); info.dataset.cut = c.cut ? "1" : "0";
    info.textContent = label + " \u00b7 " + c.seconds.toFixed(1) + " s cleaned sample (from " + c.originalSeconds.toFixed(1) + " s; silence trimmed, volume levelled)" +
      (c.cut ? " \u00b7 Only the first " + c.seconds.toFixed(1) + " s are used; a typed transcript will be ignored because it would not match." : "") +
      (c.warnings.length ? " \u00b7 " + c.warnings.join(" ") : "");
    if (fromScript) { $("c-reftext").value = READ_SCRIPTS[$("c-readlang").value] || ""; }
    status("Sample ready.", "ok"); updateButtons();
  } catch (e) { ref = null; $("c-ref-wrap").hidden = true; status(e.message || String(e), "err"); updateButtons(); }
}

// ---------- recording (MediaRecorder; raw PCM fallback for browsers without it) ----------
function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
  const order = isIOS() || (/Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Android/.test(navigator.userAgent))
    ? ["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/aac", "audio/webm;codecs=opus", "audio/webm"]
    : ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return order.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}
async function toggleRecord() {
  const btn = $("c-record");
  if (recorder || pcmRec) { stopRecording(); return; }
  let stream;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error(location.protocol !== "https:" ? "the page must be opened over https" : "this browser has no microphone access");
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const m = e && e.name === "NotAllowedError" ? "Microphone permission was denied. On iPhone: Settings > Safari > Microphone > Allow, then reload." : "Microphone unavailable: " + (e.message || e) + ".";
    status(m + " You can upload a file instead.", "err"); return;
  }
  const finish = async (blob, label) => {
    stream.getTracks().forEach((t) => t.stop()); clearInterval(recTimer);
    btn.textContent = "Record from microphone"; btn.classList.remove("recording");
    if (!blob || blob.size < 1000) { status("The recording is empty. Allow microphone access and try again.", "err"); return; }
    await setReference(blob, label, $("c-readmode").checked);
  };
  const mime = pickMime();
  if (window.MediaRecorder) {
    const chunks = [];
    try { recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); } catch { recorder = new MediaRecorder(stream); }
    const type = recorder.mimeType || mime || "audio/mp4";
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = () => { recorder = null; finish(new Blob(chunks, { type }), "Recording"); };
    recorder.start(1000);
    $("c-ref-info").dataset.recmime = type;
  } else {
    // raw PCM capture (very old browsers): Web Audio -> WAV
    const AC = window.AudioContext || window.webkitAudioContext; const ac = new AC(); await ac.resume();
    const src = ac.createMediaStreamSource(stream), proc = ac.createScriptProcessor(4096, 1, 1), bufs = [];
    proc.onaudioprocess = (e) => bufs.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(proc); proc.connect(ac.destination);
    pcmRec = { stop: () => { src.disconnect(); proc.disconnect(); const n = bufs.reduce((s, b) => s + b.length, 0), all = new Float32Array(n); let o = 0; for (const b of bufs) { all.set(b, o); o += b.length; } const sr = ac.sampleRate; ac.close(); pcmRec = null; finish(wavFromChannels([all], sr), "Recording"); } };
  }
  let t = 0; btn.textContent = "Stop recording (0 s)"; btn.classList.add("recording");
  status($("c-readmode").checked ? "Recording... read the text above aloud, then press Stop." : "Recording... speak clearly for 6-12 s, then press Stop.");
  recTimer = setInterval(() => { t++; btn.textContent = "Stop recording (" + t + " s)"; if (t >= 30) stopRecording(); }, 1000);
}
function stopRecording() { if (recorder && recorder.state !== "inactive") recorder.stop(); else if (pcmRec) pcmRec.stop(); }

// ---------- Gradio HTTP API (plain fetch, no cookies: Hugging Face Spaces answer CORS only for credential-less requests) ----------
export function humanError(e) {
  let m = e && (e.message !== undefined ? e.message : e.detail !== undefined ? e.detail : e);
  if (m && typeof m === "object") { try { m = m.message || m.error || m.detail || JSON.stringify(m); } catch { m = ""; } if (typeof m === "object") m = JSON.stringify(m); }
  m = String(m == null ? "" : m).trim();
  if (/quota|runs limit|ZeroGPU|exceeded your GPU|GPU task aborted/i.test(m)) return { text: "free GPU quota used up" + ((m.match(/Try again in [\d:]+/i) || [""])[0] ? " (" + m.match(/Try again in [\d:]+/i)[0] + ")" : ""), quota: true };
  if (/queue is full|too many/i.test(m)) return { text: "queue is full", retry: true };
  if (/sleep|paused|starting|building/i.test(m)) return { text: "the engine is waking up or paused", retry: true };
  if (/Failed to fetch|NetworkError|Load failed|network connection was lost|ERR_|terminated/i.test(m)) return { text: "network error (connection dropped or the phone screen locked)", retry: true };
  if (/timed out/i.test(m)) return { text: m };
  // Spaces sometimes fail transiently with no details (GPU hiccup); one retry usually succeeds.
  if (!m || m === "null" || m === "undefined" || m === "{}") return { text: "the engine could not process this request", retry: true };
  return { text: m.slice(0, 160) };
}
async function runProvider(key, opts, token, onStep) {
  const p = PROVIDERS[key];
  const auth = token ? { Authorization: "Bearer " + token } : {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROVIDER_TIMEOUT_MS);
  const t0 = performance.now();
  try {
    onStep("uploading sample");
    const fd = new FormData(); fd.append("files", opts.ref, "reference.wav");
    const up = await fetch(p.host + "/gradio_api/upload", { method: "POST", body: fd, credentials: "omit", headers: auth, signal: ctl.signal });
    if (!up.ok) throw new Error(up.status === 401 || up.status === 403 ? "the Hugging Face token was rejected" : "upload failed (" + up.status + ")");
    const path = (await up.json())[0];
    const file = { path, meta: { _type: "gradio.FileData" }, orig_name: "reference.wav" };
    onStep("sending request");
    const join = await fetch(p.host + "/gradio_api/call/" + p.api, { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ data: p.data({ ...opts, ref: file }) }), signal: ctl.signal });
    if (!join.ok) throw new Error("request rejected (" + join.status + ")");
    const { event_id } = await join.json();
    onStep("waiting for a free GPU / generating");
    const res = await fetch(p.host + "/gradio_api/call/" + p.api + "/" + event_id, { credentials: "omit", headers: auth, signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error("result stream failed (" + res.status + ")");
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "", ev = null;
    const tick = setInterval(() => onStep("generating... " + Math.round((performance.now() - t0) / 1000) + " s"), 1000);
    try {
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1);
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (ev === "complete") return JSON.parse(payload);
            if (ev === "error") { let msg = payload; try { msg = JSON.parse(payload); } catch {} throw new Error(msg == null ? "" : typeof msg === "string" ? msg : JSON.stringify(msg)); }
          }
        }
      }
    } finally { clearInterval(tick); }
    throw new Error("stream ended without a result");
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("timed out after " + PROVIDER_TIMEOUT_MS / 1000 + " s");
    throw e;
  } finally { clearTimeout(timer); }
}
function pickAudio(data, host) {
  const a = Array.isArray(data) ? data[0] : data;
  if (a && a.path) return host + "/gradio_api/file=" + a.path.replace(/^\/+/, "/"); // rebuilt: some Spaces return a doubled /gradio_api prefix in .url
  if (a && a.url) return a.url;
  throw new Error("no audio in the response");
}
// One chunk through one engine, with one automatic retry for transient errors; returns mono samples at SR.
async function synthChunk(key, opts, token, onStep) {
  for (let attempt = 1; ; attempt++) {
    try {
      const data = await runProvider(key, opts, token, onStep);
      const res = await fetch(pickAudio(data, PROVIDERS[key].host), { credentials: "omit" });
      if (!res.ok) throw new Error("could not fetch the generated audio (" + res.status + ")");
      const x = await decodeToMono(await res.blob(), SR);
      let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i];
      if (x.length < SR * 0.3 || Math.sqrt(s / x.length) < 0.003) throw new Error("the engine returned silent audio");
      return x;
    } catch (e) {
      const h = humanError(e);
      if (h.retry && attempt < 2) { onStep("retrying after: " + h.text); await new Promise((r) => setTimeout(r, 2500)); continue; }
      throw e;
    }
  }
}
function joinAudio(parts, pause = 0.3) {
  const gap = Math.round(pause * SR), n = parts.reduce((s, p) => s + p.length, 0) + gap * (parts.length - 1);
  const out = new Float32Array(n); let o = 0;
  parts.forEach((p, i) => { out.set(p, o); o += p.length + (i < parts.length - 1 ? gap : 0); });
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) { const g = 0.89 / peak; for (let i = 0; i < n; i++) out[i] *= g; }
  return out;
}
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { wakeLock = null; }
}

async function generate() {
  if (busy) return;
  if (!$("c-consent").checked) { status("Please confirm the consent checkbox first.", "err"); return; }
  if (!ref) { status("Add a reference sample first (upload or record).", "err"); return; }
  const text = $("c-text").value.trim();
  if (!text) { status("Type the text you want spoken.", "err"); return; }
  if (text.length > MAX_TEXT) { status("Text is limited to " + MAX_TEXT + " characters per run (the free GPU quota is small).", "err"); return; }
  // The language of the text decides the engine; fix a wrong menu choice automatically.
  let lang = $("c-lang").value; const det = detectLang(text);
  if (det && det !== lang && !(det === "hi" && lang === "mr")) { lang = det; $("c-lang").value = det; log("Language set to " + LANGS.find((l) => l[0] === det)[1] + " to match the text."); }
  const langName = LANGS.find((l) => l[0] === lang)[2];
  let refText = ref.cut ? "" : $("c-reftext").value.trim();
  if (refText && ref.speechSeconds) { // transcript must plausibly fit the sample, otherwise it hurts more than it helps
    const cps = refText.replace(/\s/g, "").length / ref.speechSeconds;
    if (cps < 2 || cps > 30) { log("Transcript ignored: it does not match the length of the sample."); refText = ""; }
  }
  const token = $("c-token").value.trim();
  if (token) localStorage.setItem("vs_hf_token", token); else localStorage.removeItem("vs_hf_token");
  const chain = chainFor(lang, !!refText);
  const chunks = splitText(text);
  busy = true; updateButtons(); $("c-log").innerHTML = ""; $("c-out-wrap").hidden = true; keepAwake(true);
  const t0 = performance.now(); const parts = []; let sticky = null; const used = new Set(); const failures = [];
  try {
    if (!chain.length) throw new Error("No engine is available for this language.");
    for (let ci = 0; ci < chunks.length; ci++) {
      const order = sticky ? [sticky, ...chain.filter((k) => k !== sticky)] : chain;
      let ok = false;
      for (const key of order) {
        const p = PROVIDERS[key]; const tp = performance.now();
        const prefix = (chunks.length > 1 ? "Part " + (ci + 1) + "/" + chunks.length + " \u00b7 " : "") + p.label + ": ";
        try {
          status(prefix + "starting..."); if (ci === 0 || key !== sticky) log(prefix + "uploading sample...");
          const x = await synthChunk(key, { text: chunks[ci], ref: ref.blob, refText, langName }, token, (s) => status(prefix + s));
          parts.push(x); sticky = key; used.add(p.label); ok = true;
          log(prefix + "done in " + ((performance.now() - tp) / 1000).toFixed(1) + " s");
          break;
        } catch (e) {
          const h = humanError(e); failures.push({ label: p.label, ...h }); log(prefix + "failed - " + h.text); console.warn(key, e);
        }
      }
      if (!ok) {
        if (parts.length) { log("Stopped at part " + (ci + 1) + "; keeping the " + parts.length + " part(s) already made."); break; }
        const quota = failures.some((f) => f.quota);
        throw new Error("All free voice engines failed. " + failures.map((f) => f.label + ": " + f.text).join(" | ") +
          (quota ? " The free anonymous GPU quota for your network is used up (mobile networks share it between many users). Paste a free Hugging Face token below (huggingface.co > Settings > Access Tokens, 'Read' type) for your own daily quota, or try again later or on Wi-Fi." : " Please try again in a minute."));
      }
    }
    const blob = wavFromChannels([joinAudio(parts)], SR);
    showOutput(blob, [...used].join(" + "), (performance.now() - t0) / 1000, parts.length < chunks.length ? " (partial: " + parts.length + "/" + chunks.length + " parts)" : "");
    status((parts.length < chunks.length ? "Partly done" : "Done") + " with " + [...used].join(" + ") + " in " + ((performance.now() - t0) / 1000).toFixed(1) + " s.", parts.length < chunks.length ? "err" : "ok");
  } catch (e) { status(e.message || String(e), "err"); }
  finally { busy = false; updateButtons(); keepAwake(false); }
}
function showOutput(blob, provider, secs, note = "") {
  if (outUrl) URL.revokeObjectURL(outUrl);
  outUrl = URL.createObjectURL(blob);
  $("c-out-wrap").hidden = false;
  const a = $("c-out-audio"); a.src = outUrl; a.load();
  const dl = $("c-download"); dl.href = outUrl; dl.download = "cloned-voice.wav";
  const dur = (blob.size - 44) / 2 / SR;
  $("c-out-info").textContent = "Engine: " + provider + " \u00b7 " + dur.toFixed(1) + " s audio \u00b7 " + (blob.size / 1024).toFixed(0) + " KB \u00b7 generated in " + secs.toFixed(1) + " s" + note;
}
function updateButtons() {
  $("c-generate").disabled = busy || !$("c-consent").checked || !ref;
  const n = $("c-text").value.length; $("c-count").textContent = n + " / " + MAX_TEXT + (n > CHUNK_CHARS ? " \u00b7 " + splitText($("c-text").value).length + " parts" : "");
}
function showScript() { $("c-script").textContent = READ_SCRIPTS[$("c-readlang").value] || READ_SCRIPTS.en; $("c-scriptbox").hidden = !$("c-readmode").checked; }

export function initClone() {
  const sel = $("c-lang"), rl = $("c-readlang");
  LANGS.forEach(([c, n]) => { for (const s of [sel, rl]) { const o = document.createElement("option"); o.value = c; o.textContent = n; s.appendChild(o); } });
  $("c-token").value = localStorage.getItem("vs_hf_token") || "";
  $("c-record").addEventListener("click", toggleRecord);
  $("c-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) setReference(f, f.name, false); e.target.value = ""; });
  $("c-consent").addEventListener("change", updateButtons);
  $("c-text").addEventListener("input", () => { const d = detectLang($("c-text").value); if (d && d !== sel.value && !(d === "hi" && sel.value === "mr")) { sel.value = d; syncRead(); } updateButtons(); });
  $("c-readmode").addEventListener("change", showScript);
  let readTouched = false; const syncRead = () => { if (!readTouched && !ref) { rl.value = sel.value; showScript(); } };
  rl.addEventListener("change", () => { readTouched = true; showScript(); });
  sel.addEventListener("change", syncRead);
  $("c-generate").addEventListener("click", generate);
  $("c-text").removeAttribute("maxlength");
  attachFormatPicker($("c-download"), "wav", "cloned-voice");
  showScript(); updateButtons();
}
