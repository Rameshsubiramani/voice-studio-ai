import { attachFormatPicker, cleanMp3 } from "./convert.js";
// Story / Podcast mode: source text -> two-host (male + female) script -> single MP3.
const $ = (id) => document.getElementById(id);
const SILENCE_FRAME_B64 = "//NkxAAAAANIAAAAAExBTUUzLjEwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // one silent MPEG-2 L3 frame: 24 kHz, mono, 48 kbps = 144 bytes = 24 ms
const FRAME_MS = 24;
const BYTES_PER_SEC = 6000; // 48 kbps CBR, same as edge-tts output

const LANGS = [
  ["en", "English", "en-US-AndrewNeural", "en-US-AriaNeural"],
  ["ta", "Tamil (தமிழ்)", "ta-IN-ValluvarNeural", "ta-IN-PallaviNeural"],
  ["hi", "Hindi (हिन्दी)", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural"],
  ["te", "Telugu", "te-IN-MohanNeural", "te-IN-ShrutiNeural"],
  ["ml", "Malayalam", "ml-IN-MidhunNeural", "ml-IN-SobhanaNeural"],
  ["kn", "Kannada", "kn-IN-GaganNeural", "kn-IN-SapnaNeural"],
  ["bn", "Bengali", "bn-IN-BashkarNeural", "bn-IN-TanishaaNeural"],
  ["mr", "Marathi", "mr-IN-ManoharNeural", "mr-IN-AarohiNeural"],
  ["gu", "Gujarati", "gu-IN-NiranjanNeural", "gu-IN-DhwaniNeural"],
  ["es", "Spanish", "es-ES-AlvaroNeural", "es-ES-ElviraNeural"],
  ["fr", "French", "fr-FR-YvesNeural", "fr-FR-YvetteNeural"],
  ["de", "German", "de-DE-ChristophNeural", "de-DE-TanjaNeural"],
];
const MALE_LABELS = new Set(["male", "m", "man", "boy", "he", "a", "host a", "host 1", "speaker 1", "voice 1", "ஆண்", "पुरुष"]);
const FEMALE_LABELS = new Set(["female", "f", "woman", "girl", "she", "b", "host b", "host 2", "speaker 2", "voice 2", "பெண்", "महिला", "स्त्री"]);

let voices = [];
const cache = new Map(); // voice|rate|text -> Blob
let busy = false;
let currentUrl = null;

function status(msg, cls = "") { const s = $("s-status"); s.textContent = msg; s.className = cls; }
function progress(p) { const b = $("s-progress"); b.hidden = p == null; if (p != null) $("s-bar").style.width = Math.round(p * 100) + "%"; }
function voiceLabel(v) { return v[0].split("-").slice(2).join("-").replace(/Neural$/, "").replace(/Multilingual$/, " (multilingual)") + " (" + v[2] + ")"; }

// ---------- script parsing ----------
export function parseScript(text) {
  const lines = []; const custom = new Map(); // custom name -> "male"|"female"
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const t = raw.trim(); if (!t) continue;
    const m = t.match(/^([^:\uFF1A\n]{1,28}?)\s*[:\uFF1A]\s*(.*)$/u);
    let key = null, name = null, body = t;
    if (m && m[2] !== undefined && !/^https?$/i.test(m[1])) {
      const lab = m[1].trim().toLowerCase().replace(/[*_#]+/g, "").trim();
      if (MALE_LABELS.has(lab)) { key = "male"; name = m[1].trim(); body = m[2]; }
      else if (FEMALE_LABELS.has(lab)) { key = "female"; name = m[1].trim(); body = m[2]; }
      else if (m[1].trim().split(/\s+/).length <= 3 && m[2].trim()) {
        if (!custom.has(lab)) custom.set(lab, custom.size % 2 === 0 ? "male" : "female");
        key = custom.get(lab); name = m[1].trim(); body = m[2];
      }
    }
    body = body.replace(/^[\s"'\u201C\u201D]+|[\s"'\u201C\u201D]+$/g, "").trim();
    if (!key) { // continuation of previous speaker (or male if first)
      if (lines.length) { lines[lines.length - 1].text += " " + t; continue; }
      key = "male"; name = "Male";
    }
    if (body) lines.push({ key, name, text: body });
  }
  return { lines, custom: [...custom.entries()] };
}
function toScriptText(lines) { return lines.map((l) => (l.key === "male" ? "Male" : "Female") + ": " + l.text).join("\n"); }

// ---------- narrate as-is ----------
export function narrateScript(source, byParagraph = true) {
  const paras = source.replace(/\r/g, "").split(/\n\s*\n|\n/).map((p) => p.trim()).filter(Boolean);
  const out = []; let narrator = 0; let lastWasQuote = false;
  const opposite = (k) => (k === "male" ? "female" : "male");
  const sentences = (s) => s.split(/(?<=[.!?\u0964\u2026])\s+/u).map((x) => x.trim()).filter(Boolean);
  for (const p of paras) {
    const parts = []; // {quote:boolean, text}
    const re = /[\u201C"]([^"\u201D\u201C]{1,600}?)[\u201D"]/g; let last = 0, m;
    while ((m = re.exec(p))) {
      if (m.index > last) parts.push({ quote: false, text: p.slice(last, m.index) });
      parts.push({ quote: true, text: m[1] }); last = re.lastIndex;
    }
    if (last < p.length) parts.push({ quote: false, text: p.slice(last) });
    const narKey = () => (narrator % 2 === 0 ? "male" : "female");
    for (const part of parts) {
      const txt = part.text.replace(/^[\s,:;\-\u2013\u2014]+|[\s,:;\-\u2013\u2014]+$/g, "").trim();
      if (!txt || !/[\p{L}\p{N}]/u.test(txt)) continue;
      if (part.quote) {
        const k = lastWasQuote ? opposite(out[out.length - 1].key) : opposite(narKey());
        out.push({ key: k, text: txt, quote: true }); lastWasQuote = true;
      } else if (byParagraph) {
        out.push({ key: narKey(), text: txt }); lastWasQuote = false;
      } else {
        for (const s of sentences(txt)) { out.push({ key: narKey(), text: s }); narrator++; }
        lastWasQuote = false;
      }
    }
    if (byParagraph) narrator++;
  }
  // merge consecutive same-speaker non-quote lines when they are very short
  return out.slice(0, 120);
}


const CONV = {
  en: { intro: ["Hi everyone, and welcome! Today we have a story to share.", "Sounds great. Go ahead, I am all ears."],
        react: ["Hmm, interesting.", "Oh wow, I did not expect that.", "Right, and then?", "That is a powerful moment.", "I see. Please go on."],
        outro: ["And that is the end of our story. Thank you for listening!", "Thanks everyone, see you next time."] },
  ta: { intro: ["அனைவருக்கும் வணக்கம்! இன்று உங்களுக்காக ஒரு கதை சொல்கிறேன்.", "சரி, கேட்கத் தயாராக இருக்கிறேன். தொடங்குங்கள்!"],
        react: ["ஓ, அப்படியா?", "சுவாரசியமாக இருக்கிறதே!", "அடடே, பிறகு என்ன நடந்தது?", "ஆமாம், புரிகிறது. தொடருங்கள்.", "மிகவும் அருமை."],
        outro: ["இதுவே இன்றைய கதை. கேட்டதற்கு நன்றி!", "மீண்டும் சந்திப்போம், நன்றி!"] },
  hi: { intro: ["सभी को नमस्कार! आज हम आपके लिए एक कहानी लाए हैं।", "बहुत बढ़िया, शुरू कीजिए, मैं सुन रहा हूँ।"],
        react: ["अच्छा, फिर क्या हुआ?", "वाह, यह तो दिलचस्प है!", "हम्म, समझ गया। आगे बताइए।", "सचमुच, बहुत असरदार बात है।", "अरे वाह!"],
        outro: ["यह थी आज की कहानी। सुनने के लिए धन्यवाद!", "फिर मिलेंगे, नमस्कार!"] },
};
export function conversationalize(lines, lang) {
  const c = CONV[lang]; if (!c) return lines;
  const out = [{ key: "female", text: c.intro[0] }, { key: "male", text: c.intro[1] }];
  let sinceReact = 0, r = 0;
  for (const l of lines) {
    out.push(l.quote ? l : { ...l, key: "female" });
    sinceReact++;
    if (!l.quote && sinceReact >= 3) { out.push({ key: "male", text: c.react[r++ % c.react.length] }); sinceReact = 0; }
  }
  out.push({ key: "female", text: c.outro[0] }, { key: "male", text: c.outro[1] });
  return out;
}

// ---------- audio ----------
const silenceFrame = Uint8Array.from(atob(SILENCE_FRAME_B64), (c) => c.charCodeAt(0));
function silenceBlob(ms) {
  const n = Math.max(0, Math.round(ms / FRAME_MS));
  const buf = new Uint8Array(n * silenceFrame.length);
  for (let i = 0; i < n; i++) buf.set(silenceFrame, i * silenceFrame.length);
  return new Blob([buf], { type: "audio/mpeg" });
}
function splitLong(text, max = 1200) {
  if (text.length <= max) return [text];
  const out = []; let cur = "";
  for (const s of text.split(/(?<=[.!?\u0964\u2026])\s+/u)) {
    if ((cur + " " + s).trim().length > max) { if (cur) out.push(cur); cur = s; while (cur.length > max) { out.push(cur.slice(0, max)); cur = cur.slice(max); } }
    else cur = (cur + " " + s).trim();
  }
  if (cur) out.push(cur); return out;
}
async function ttsPart(text, voice, rate) {
  const key = voice + "|" + rate + "|" + text;
  if (cache.has(key)) return cache.get(key);
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, voice, rate, pitch: "+0Hz" }) });
      if (res.ok) { const b = await cleanMp3(await res.blob()); if (b.size < 500) throw new Error("empty audio"); cache.set(key, b); return b; }
      const j = await res.json().catch(() => ({}));
      lastErr = new Error(j.error || "Server error " + res.status);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
  }
  throw lastErr;
}

async function generateAudio() {
  if (busy) return;
  const parsed = parseScript($("s-script").value);
  if (!parsed.lines.length) { status("The script is empty. Create one or type lines like \"Male: ...\" and \"Female: ...\".", "err"); return; }
  if (parsed.lines.length > 120) { status("Script has " + parsed.lines.length + " lines; the limit is 120.", "err"); return; }
  const voiceFor = { male: $("s-male").value, female: $("s-female").value };
  const rateVal = +$("s-rate").value; const rate = (rateVal >= 0 ? "+" : "") + rateVal + "%";
  const pauseMs = +$("s-pause").value;
  busy = true; $("s-generate").disabled = true; $("s-create").disabled = true;
  const t0 = performance.now();
  try {
    const jobs = []; // {line index, part index, text}
    parsed.lines.forEach((l, i) => splitLong(l.text).forEach((t, p) => jobs.push({ i, p, text: t, voice: voiceFor[l.key] })));
    const results = new Array(jobs.length); let done = 0, next = 0;
    status("Generating voices: 0 / " + jobs.length); progress(0);
    const worker = async () => {
      while (next < jobs.length) {
        const j = next++;
        try { results[j] = await ttsPart(jobs[j].text, jobs[j].voice, rate); }
        catch (e) { throw new Error("Line " + (jobs[j].i + 1) + ": " + (e.message || e)); }
        done++; status("Generating voices: " + done + " / " + jobs.length); progress(done / jobs.length);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // stitch with pauses; compute per-line start times from CBR byte counts
    const parts = []; const starts = []; let bytes = 0;
    const pause = silenceBlob(pauseMs);
    let jobIdx = 0;
    parsed.lines.forEach((l, i) => {
      starts[i] = bytes / BYTES_PER_SEC;
      while (jobIdx < jobs.length && jobs[jobIdx].i === i) { parts.push(results[jobIdx]); bytes += results[jobIdx].size; jobIdx++; }
      if (i < parsed.lines.length - 1) { parts.push(pause); bytes += pause.size; }
    });
    const blob = new Blob(parts, { type: "audio/mpeg" });
    showResult(blob, parsed.lines, voiceFor, starts, (performance.now() - t0) / 1000);
    status("Done in " + ((performance.now() - t0) / 1000).toFixed(1) + " s. Press play or download below.", "ok");
  } catch (e) {
    console.error(e); status("Error: " + (e.message || e) + " (press Generate audio again to retry the missing lines)", "err");
  } finally { busy = false; $("s-generate").disabled = false; $("s-create").disabled = false; setTimeout(() => progress(null), 800); }
}

function showResult(blob, lines, voiceFor, starts, secs) {
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = URL.createObjectURL(blob);
  $("s-result").hidden = false;
  const audio = $("s-audio"); audio.src = currentUrl;
  const dl = $("s-download"); dl.href = currentUrl; dl.download = "voice-studio-story.mp3";
  $("s-meta").textContent = (blob.size / 1024).toFixed(0) + " KB \u00b7 " + lines.length + " lines \u00b7 generated in " + secs.toFixed(1) + " s";
  audio.addEventListener("loadedmetadata", () => { $("s-meta").textContent = audio.duration.toFixed(1) + " s \u00b7 " + (blob.size / 1024).toFixed(0) + " KB \u00b7 " + lines.length + " lines \u00b7 generated in " + secs.toFixed(1) + " s"; }, { once: true });
  const ul = $("s-transcript"); ul.innerHTML = "";
  lines.forEach((l, i) => {
    const li = document.createElement("li"); li.dataset.voice = voiceFor[l.key]; li.dataset.speaker = l.key; li.dataset.start = starts[i].toFixed(2);
    const b = document.createElement("span"); b.className = "badge " + l.key; b.textContent = l.key === "male" ? "Male" : "Female";
    b.title = voiceFor[l.key];
    const t = document.createElement("span"); t.textContent = l.text;
    li.append(b, t);
    li.addEventListener("click", () => { audio.currentTime = starts[i]; audio.play(); });
    ul.append(li);
  });
  const items = [...ul.children];
  audio.ontimeupdate = () => {
    let idx = 0; for (let i = 0; i < starts.length; i++) if (audio.currentTime >= starts[i] - 0.05) idx = i;
    items.forEach((el, i) => el.classList.toggle("playing", i === idx && !audio.paused));
  };
  audio.onpause = () => items.forEach((el) => el.classList.remove("playing"));
  $("s-result").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ---------- source handling ----------
async function pdfToText(file) {
  const pdfjs = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  let out = "";
  for (let p = 1; p <= Math.min(doc.numPages, 40); p++) {
    const page = await doc.getPage(p); const c = await page.getTextContent();
    out += c.items.map((i) => i.str + (i.hasEOL ? "\n" : " ")).join("") + "\n\n";
  }
  return out.trim();
}
async function loadFile(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { status("File is larger than 5 MB.", "err"); return; }
  try {
    status("Reading " + file.name + "...");
    const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    const text = isPdf ? await pdfToText(file) : await file.text();
    if (!text.trim()) throw new Error("No readable text found in the file.");
    $("s-source").value = text.slice(0, 30000); updateSourceCount();
    status("Loaded " + file.name + " (" + Math.min(text.length, 30000) + " characters).", "ok");
  } catch (e) { status("Could not read file: " + (e.message || e), "err"); }
}
function updateSourceCount() {
  const n = $("s-source").value.length;
  $("s-count").textContent = n + " characters" + (mode() === "ai" && n > 6000 ? " (the AI writer uses the first 6,000)" : "");
}

// ---------- UI wiring ----------
const mode = () => document.querySelector("input[name=s-mode]:checked").value;
function currentLang() { return LANGS.find((l) => l[0] === $("s-lang").value); }
function fillVoices() {
  const [code, , dm, df] = currentLang();
  const list = voices.filter((v) => v[2].startsWith(code + "-"));
  for (const [id, g, def] of [["s-male", "M", dm], ["s-female", "F", df]]) {
    const sel = $(id); sel.innerHTML = "";
    list.filter((v) => v[1] === g).sort((a, b) => (a[0] === def ? -1 : b[0] === def ? 1 : a[0].localeCompare(b[0]))).forEach((v) => {
      const o = document.createElement("option"); o.value = v[0]; o.textContent = voiceLabel(v); sel.appendChild(o);
    });
  }
}
function updateMode() {
  const m = mode();
  $("s-source-wrap").hidden = m === "manual";
  $("s-ai-opts").hidden = m !== "ai";
  $("s-narr-opts").hidden = m !== "narrate";
  $("s-conv-wrap").hidden = m !== "narrate" || !CONV[$("s-lang").value];
  $("s-create").hidden = m === "manual";
  $("s-create").textContent = m === "ai" ? "Write script with AI" : "Split into script";
  $("s-hint").textContent = m === "ai" ? "A free AI writer turns your source into a conversation between a male and a female host, in the language chosen above."
    : m === "narrate" ? "No AI needed: your text is split into paragraphs (or sentences) read alternately by the male and female voice; quoted dialogue goes to the other voice."
    : "Type your own script below. Start each line with Male: / Female: (or A: / B:, or any custom names - the first name gets the male voice, the second the female voice).";
  if (m === "manual" && !$("s-script").value.trim()) $("s-script").placeholder = "Male: Welcome to our story.\nFemale: Thank you! Let's begin.";
  updateSourceCount();
}
function showMapping(custom) {
  $("s-map").textContent = custom.length ? "Custom names \u2192 voices: " + custom.map(([n, k]) => n + " = " + k).join(", ") : "";
}

async function createScript() {
  const src = $("s-source").value.trim();
  if (src.length < 20) { status("Paste a story or notes first (at least 20 characters).", "err"); return; }
  const m = mode();
  if (m === "narrate") {
    let lines = narrateScript(src, $("s-split").value === "paragraph");
    if ($("s-conv").checked && CONV[$("s-lang").value]) lines = conversationalize(lines.map((l) => (l.quote ? { ...l, key: "male" } : l)), $("s-lang").value);
    if (!lines.length) { status("Could not split the text into lines.", "err"); return; }
    $("s-script").value = toScriptText(lines); status("Script ready: " + lines.length + " lines. Edit it if you like, then generate audio.", "ok"); return;
  }
  $("s-create").disabled = true; status("Asking the AI writer... (can take up to a minute)"); progress(0.15);
  const t0 = performance.now();
  try {
    const res = await fetch("/api/script", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: src, lang: $("s-lang").value, style: $("s-style").value }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.lines) throw Object.assign(new Error(j.error || "Server error " + res.status), { details: j.details });
    $("s-script").value = toScriptText(j.lines.map((l) => ({ key: l.speaker, text: l.text })));
    status("Script written by " + j.provider + " (" + j.model + ") in " + ((performance.now() - t0) / 1000).toFixed(1) + " s: " + j.lines.length + " lines. Edit it, then generate audio.", "ok");
  } catch (e) {
    console.warn(e.details);
    status((e.message || e) + " Try again later, or use \"Narrate as-is\" / \"Manual script\". (" + ((e.details || []).join("; ").slice(0, 200)) + ")", "err");
  } finally { $("s-create").disabled = false; setTimeout(() => progress(null), 500); }
}

export async function initStory() {
  voices = await (await fetch("./voices-cloud.json")).json();
  const sel = $("s-lang");
  LANGS.forEach(([c, n]) => { const o = document.createElement("option"); o.value = c; o.textContent = n; sel.appendChild(o); });
  fillVoices(); updateMode();
  sel.addEventListener("change", () => { fillVoices(); updateMode(); });
  document.querySelectorAll("input[name=s-mode]").forEach((r) => r.addEventListener("change", updateMode));
  $("s-source").addEventListener("input", updateSourceCount);
  $("s-file").addEventListener("change", (e) => loadFile(e.target.files[0]));
  $("s-rate").addEventListener("input", () => { $("s-rate-val").textContent = (+$("s-rate").value >= 0 ? "+" : "") + $("s-rate").value + "%"; });
  $("s-pause").addEventListener("input", () => { $("s-pause-val").textContent = $("s-pause").value + " ms"; });
  $("s-script").addEventListener("input", () => showMapping(parseScript($("s-script").value).custom));
  $("s-create").addEventListener("click", createScript);
  $("s-generate").addEventListener("click", generateAudio);
  attachFormatPicker($("s-download"), "mp3", "voice-studio-story");
  $("s-sample").addEventListener("click", () => {
    const l = $("s-lang").value;
    $("s-source").value = SAMPLE_STORIES[l] || SAMPLE_STORIES.en; updateSourceCount();
  });
}

const SAMPLE_STORIES = {
  en: "Muthu was a poor farmer in a small village. One year the rains failed and the fields turned to dust. One by one, his neighbours packed their things and left. Muthu stayed. Every morning he picked up his shovel and dug a well, even though people laughed at him. \"You will never find water,\" they said. \"Then I will find out why I was wrong,\" he replied. After forty days of digging, cool water finally rose from the ground. Muthu did not keep it for himself. He shared it with every farm around, and the neighbours came back one by one. The village turned green again, and children there still hear the story: patience and sharing can change a whole village.",
  ta: "முத்து ஒரு சிறிய கிராமத்தில் வாழ்ந்த ஏழை விவசாயி. ஒரு வருடம் மழை பெய்யவில்லை, வயல்கள் தூசியாக மாறின. அண்டை வீட்டார் ஒவ்வொருவராக ஊரை விட்டுச் சென்றார்கள். முத்து மட்டும் தங்கினான். தினமும் காலையில் மண்வெட்டியை எடுத்து கிணறு தோண்டினான். மக்கள் சிரித்தார்கள். \"உனக்கு ஒருபோதும் தண்ணீர் கிடைக்காது\" என்றார்கள். \"கிடைக்காவிட்டால் ஏன் என்று தெரிந்துகொள்வேன்\" என்றான் முத்து. நாற்பது நாள் தோண்டிய பிறகு குளிர்ந்த நீர் பொங்கி வந்தது. முத்து அதைத் தனக்காக வைத்துக்கொள்ளவில்லை. எல்லா வயல்களுக்கும் பகிர்ந்தான். மக்கள் மீண்டும் திரும்பினார்கள். கிராமம் மீண்டும் பசுமையானது. பொறுமையும் பகிர்வும் ஒரு ஊரையே மாற்றும் என்பதே இக்கதையின் பாடம்.",
  hi: "मुथु एक छोटे से गाँव का ग़रीब किसान था। एक साल बारिश नहीं हुई और खेत धूल बन गए। पड़ोसी एक-एक करके गाँव छोड़कर चले गए। मुथु वहीं रुका रहा। हर सुबह वह फावड़ा उठाकर कुआँ खोदता। लोग उस पर हँसते थे। \"तुम्हें कभी पानी नहीं मिलेगा,\" उन्होंने कहा। \"तो मैं जान लूँगा कि मैं ग़लत क्यों था,\" उसने जवाब दिया। चालीस दिन खोदने के बाद ठंडा पानी निकल आया। मुथु ने उसे अपने पास नहीं रखा, उसने सारे खेतों में बाँट दिया। लोग वापस लौट आए और गाँव फिर हरा हो गया। धैर्य और बाँटने की भावना पूरे गाँव को बदल सकती है।",
};
