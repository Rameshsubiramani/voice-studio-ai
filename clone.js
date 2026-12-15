import { fileToMonoWav, decodeNative, attachFormatPicker } from "./convert.js";
// Voice Clone tab: reference sample + text -> speech in that voice.
// The browser talks directly to free public Hugging Face Spaces through the Gradio API, so the audio
// never passes through (or is stored on) this site's server, and quotas are per visitor, not shared.
const $ = (id) => document.getElementById(id);
const SR = 24000, MAX_REF_S = 15, MIN_REF_S = 3, MAX_TEXT = 300, PROVIDER_TIMEOUT_MS = 170000;

const INDIC = new Set(["ta", "hi", "te", "ml", "kn", "bn", "mr", "gu", "pa", "or", "as"]);
const LANGS = [["en", "English", "English"], ["ta", "Tamil (தமிழ்)", "Tamil"], ["hi", "Hindi (हिन्दी)", "Hindi"], ["te", "Telugu", "Telugu"], ["ml", "Malayalam", "Malayalam"], ["kn", "Kannada", "Kannada"], ["bn", "Bengali", "Bengali"], ["mr", "Marathi", "Marathi"], ["gu", "Gujarati", "Gujarati"]];

// Providers in preference order per language. Each: space id, api name, how to build args, and what it needs.
const PROVIDERS = {
  indicf5: { label: "IndicF5 (AI4Bharat)", host: "https://ai4bharat-indicf5.hf.space", needsRefText: true, api: "synthesize_speech",
    data: (o) => [o.text, o.ref, o.refText] },
  chatterbox: { label: "Chatterbox (Resemble AI)", host: "https://resembleai-chatterbox.hf.space", needsRefText: false, api: "generate_tts_audio",
    data: (o) => [o.text, o.ref, 0.5, 0.8, 0, 0.5, false] },
  f5: { label: "F5-TTS (E2-F5-TTS)", host: "https://mrfakename-e2-f5-tts.hf.space", needsRefText: false, api: "predict",
    data: (o) => [o.ref, o.refText || "", o.text, false] },
  omni: { label: "OmniVoice (k2-fsa)", host: "https://k2-fsa-omnivoice.hf.space", needsRefText: false, api: "_clone_fn",
    data: (o) => [o.text, o.langName, o.ref, o.refText || "", "", 32, 2.0, true, 1.0, null, true, true] },
};
function chainFor(lang, hasRefText) {
  const order = lang === "en" ? ["chatterbox", "f5", "omni"] : INDIC.has(lang) ? ["indicf5", "omni"] : ["omni"];
  return order.filter((k) => !(PROVIDERS[k].needsRefText && !hasRefText));
}

let refBlob = null; // 24 kHz mono WAV Blob of the reference sample
let refUrl = null, outUrl = null, busy = false, recorder = null, recChunks = [], recTimer = null;

const status = (m, c = "") => { const s = $("c-status"); s.textContent = m; s.className = c; };
const log = (m) => { const li = document.createElement("li"); li.textContent = m; $("c-log").prepend(li); };

// ---------- audio helpers ----------
function wavFromFloat32(x, sr) {
  const buf = new ArrayBuffer(44 + x.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + x.length * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) { const s = Math.max(-1, Math.min(1, x[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: "audio/wav" });
}
async function normalizeReference(blobOrFile) {
  // Any common audio or video file: the browser decodes what it can, ffmpeg.wasm handles the rest.
  const conv = await fileToMonoWav(blobOrFile, { sampleRate: SR, maxSeconds: 120, onStatus: (m) => status(m) });
  let decoded;
  try { decoded = await decodeNative(conv.blob); } catch { throw new Error("Could not read audio from this file."); }
  const dur = decoded.duration;
  if (dur < MIN_REF_S) throw new Error("Sample is only " + dur.toFixed(1) + " s. Use about 5-15 s of clear speech.");
  const keep = Math.min(dur, MAX_REF_S);
  const x = decoded.getChannelData(0).slice(0, Math.round(keep * SR));
  // quality checks: clipping and level
  let peak = 0, clip = 0, sum = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; if (a > 0.99) clip++; sum += x[i] * x[i]; }
  const rms = Math.sqrt(sum / x.length);
  const warnings = [];
  if (rms < 0.01) warnings.push("The sample is very quiet.");
  if (clip / x.length > 0.01) warnings.push("The sample is clipping (too loud).");
  if (dur > MAX_REF_S) warnings.push("Sample is " + dur.toFixed(0) + " s long; only the first " + MAX_REF_S + " s are used" + ($("c-reftext").value.trim() ? " and your transcript may not match, so it will be ignored." : "."));
  return { blob: wavFromFloat32(x, SR), seconds: keep, trimmed: dur > MAX_REF_S, warnings, method: conv.method };
}
async function setReference(blobOrFile, label) {
  try {
    status("Preparing sample...");
    const r = await normalizeReference(blobOrFile);
    refBlob = r.blob; refBlob._trimmed = r.trimmed;
    if (refUrl) URL.revokeObjectURL(refUrl);
    refUrl = URL.createObjectURL(refBlob);
    $("c-ref-audio").src = refUrl; $("c-ref-wrap").hidden = false;
    $("c-ref-info").dataset.decoder = r.method; $("c-ref-info").textContent = label + " \u00b7 " + r.seconds.toFixed(1) + " s" + (r.warnings.length ? " \u00b7 " + r.warnings.join(" ") : "");
    status("Sample ready.", "ok"); updateButtons();
  } catch (e) { refBlob = null; $("c-ref-wrap").hidden = true; status(e.message || String(e), "err"); updateButtons(); }
}

// ---------- recording ----------
async function toggleRecord() {
  const btn = $("c-record");
  if (recorder) { recorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recChunks = []; recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop()); clearInterval(recTimer);
      const blob = new Blob(recChunks, { type: recorder.mimeType || "audio/webm" }); recorder = null;
      btn.textContent = "Record from microphone"; btn.classList.remove("recording");
      await setReference(blob, "Recording");
    };
    let t = 0; btn.textContent = "Stop recording (0 s)"; btn.classList.add("recording");
    recTimer = setInterval(() => { t++; btn.textContent = "Stop recording (" + t + " s)"; if (t >= 30) recorder && recorder.stop(); }, 1000);
    recorder.start();
  } catch (e) { status("Microphone unavailable: " + (e.message || e) + ". You can upload a file instead.", "err"); }
}

// ---------- Gradio HTTP API (plain fetch, no cookies: Hugging Face Spaces answer CORS only for credential-less requests) ----------
function humanError(e) {
  let m = e && (e.message || e.detail || e);
  if (m && typeof m === "object") { try { m = m.message || m.error || m.detail || JSON.stringify(m); } catch { m = "unknown error"; } if (typeof m === "object") m = JSON.stringify(m); }
  m = String(m || "unknown error");
  if (/quota|runs limit|ZeroGPU/i.test(m)) return "free GPU quota used up (" + (m.match(/Try again in [\d:]+/i) || [""])[0] + ")";
  if (/queue is full|too many/i.test(m)) return "queue is full";
  if (/sleep|paused|starting|build/i.test(m)) return "the Space is waking up or paused";
  if (/Failed to fetch|NetworkError/i.test(m)) return "could not reach the Space (it may be paused or busy)";
  return m.slice(0, 160);
}
async function runProvider(key, opts, token) {
  const p = PROVIDERS[key];
  const auth = token ? { Authorization: "Bearer " + token } : {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROVIDER_TIMEOUT_MS);
  const t0 = performance.now();
  try {
    log(p.label + ": uploading sample...");
    status(p.label + ": uploading sample...");
    const fd = new FormData(); fd.append("files", opts.ref, "reference.wav");
    const up = await fetch(p.host + "/gradio_api/upload", { method: "POST", body: fd, credentials: "omit", headers: auth, signal: ctl.signal });
    if (!up.ok) throw new Error("upload failed (" + up.status + ")");
    const path = (await up.json())[0];
    const file = { path, meta: { _type: "gradio.FileData" }, orig_name: "reference.wav" };
    const data = p.data({ ...opts, ref: file });
    const join = await fetch(p.host + "/gradio_api/call/" + p.api, { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ data }), signal: ctl.signal });
    if (!join.ok) throw new Error("request rejected (" + join.status + ")");
    const { event_id } = await join.json();
    status(p.label + ": waiting for a free GPU / generating...");
    const res = await fetch(p.host + "/gradio_api/call/" + p.api + "/" + event_id, { credentials: "omit", headers: auth, signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error("result stream failed (" + res.status + ")");
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "", ev = null;
    const tick = setInterval(() => status(p.label + ": waiting for a free GPU / generating... " + Math.round((performance.now() - t0) / 1000) + " s"), 1000);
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
            if (ev === "error") { let msg = payload; try { msg = JSON.parse(payload); } catch {} throw new Error(msg || "The Space reported an error with no details (usually its free GPU quota is used up)"); }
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
async function generate() {
  if (busy) return;
  if (!$("c-consent").checked) { status("Please confirm the consent checkbox first.", "err"); return; }
  if (!refBlob) { status("Add a reference sample first (upload or record).", "err"); return; }
  const text = $("c-text").value.trim();
  if (!text) { status("Type the text you want spoken.", "err"); return; }
  if (text.length > MAX_TEXT) { status("Text is limited to " + MAX_TEXT + " characters (free GPU quota is tiny).", "err"); return; }
  const lang = $("c-lang").value, langName = LANGS.find((l) => l[0] === lang)[2];
  const refText = refBlob._trimmed ? "" : $("c-reftext").value.trim();
  const token = $("c-token").value.trim();
  if (token) localStorage.setItem("vs_hf_token", token); else localStorage.removeItem("vs_hf_token");
  const chain = chainFor(lang, !!refText);
  busy = true; updateButtons(); $("c-log").innerHTML = ""; $("c-out-wrap").hidden = true;
  const t0 = performance.now(); const failures = [];
  try {
    if (!chain.length) throw new Error("No provider available for this language without a transcript. Type what is said in the sample.");
    const ref = refBlob;
    for (const key of chain) {
      const p = PROVIDERS[key]; const tp = performance.now();
      try {
        status(p.label + ": starting..."); 
        const data = await runProvider(key, { text, ref, refText, langName }, token);
        const url = pickAudio(data, p.host);
        const res = await fetch(url); if (!res.ok) throw new Error("could not fetch the generated audio (" + res.status + ")");
        const blob = await res.blob();
        showOutput(blob, p.label, (performance.now() - tp) / 1000);
        status("Done with " + p.label + " in " + ((performance.now() - t0) / 1000).toFixed(1) + " s.", "ok");
        log(p.label + ": success in " + ((performance.now() - tp) / 1000).toFixed(1) + " s");
        return;
      } catch (e) {
        const why = humanError(e); failures.push(p.label + ": " + why); log(p.label + " failed - " + why);
        console.warn(key, e);
      }
    }
    const quota = failures.some((f) => /quota/.test(f));
    throw new Error("All free voice engines failed. " + failures.join(" | ") + (quota ? " Tip: paste a free Hugging Face token below for a larger daily quota, or try again later." : ""));
  } catch (e) { status(e.message || String(e), "err"); }
  finally { busy = false; updateButtons(); }
}
function showOutput(blob, provider, secs) {
  if (outUrl) URL.revokeObjectURL(outUrl);
  outUrl = URL.createObjectURL(blob);
  $("c-out-wrap").hidden = false;
  const a = $("c-out-audio"); a.src = outUrl;
  const dl = $("c-download"); dl.href = outUrl; dl.download = "cloned-voice.wav";
  $("c-out-info").textContent = "Engine: " + provider + " \u00b7 " + (blob.size / 1024).toFixed(0) + " KB \u00b7 generated in " + secs.toFixed(1) + " s";
  a.addEventListener("loadedmetadata", () => { $("c-out-info").textContent = "Engine: " + provider + " \u00b7 " + a.duration.toFixed(1) + " s audio \u00b7 " + (blob.size / 1024).toFixed(0) + " KB \u00b7 generated in " + secs.toFixed(1) + " s"; }, { once: true });
}
function updateButtons() { $("c-generate").disabled = busy || !$("c-consent").checked || !refBlob; $("c-count").textContent = $("c-text").value.length + " / " + MAX_TEXT; }

export function initClone() {
  const sel = $("c-lang");
  LANGS.forEach(([c, n]) => { const o = document.createElement("option"); o.value = c; o.textContent = n; sel.appendChild(o); });
  $("c-token").value = localStorage.getItem("vs_hf_token") || "";
  $("c-record").addEventListener("click", toggleRecord);
  $("c-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) setReference(f, f.name); });
  $("c-consent").addEventListener("change", updateButtons);
  $("c-text").addEventListener("input", updateButtons);
  $("c-generate").addEventListener("click", generate);
  attachFormatPicker($("c-download"), "wav", "cloned-voice");
  updateButtons();
}
