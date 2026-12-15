"""Voice Studio AI - cloud text-to-speech endpoint (Vercel Python serverless function).

POST /api/tts  {"text": "...", "voice": "ta-IN-PallaviNeural", "rate": "+0%", "pitch": "+0Hz"}
  -> audio/mpeg bytes

Uses the open-source `edge-tts` library (LGPL-3.0), which talks to Microsoft Edge's
read-aloud neural voices. No API key and no account are required.
"""
import asyncio
import json
import re
from http.server import BaseHTTPRequestHandler

import edge_tts

MAX_CHARS = 3000
VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Z]{2}(-[A-Za-z]+)?-[A-Za-z]+Neural$")
RATE_RE = re.compile(r"^[+-]\d{1,3}%$")
PITCH_RE = re.compile(r"^[+-]\d{1,3}Hz$")


async def synth(text, voice, rate, pitch):
    comm = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
    audio = bytearray()
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            audio += chunk["data"]
    return bytes(audio)


class handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code, msg):
        self._send(code, json.dumps({"error": msg}).encode())

    def do_GET(self):
        self._send(200, json.dumps({"ok": True, "engine": "edge-tts", "max_chars": MAX_CHARS}).encode())

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 60000:
                return self._err(400, "Request body missing or too large")
            data = json.loads(self.rfile.read(n))
            text = str(data.get("text", "")).strip()
            voice = str(data.get("voice", ""))
            rate = str(data.get("rate", "+0%"))
            pitch = str(data.get("pitch", "+0Hz"))
        except Exception:
            return self._err(400, "Invalid JSON")
        if not text:
            return self._err(400, "Text is empty")
        if len(text) > MAX_CHARS:
            return self._err(400, "Text too long (max %d characters per request)" % MAX_CHARS)
        if not VOICE_RE.match(voice):
            return self._err(400, "Invalid voice")
        if not RATE_RE.match(rate) or not PITCH_RE.match(pitch):
            return self._err(400, "Invalid rate or pitch")
        try:
            audio = asyncio.run(synth(text, voice, rate, pitch))
        except Exception as e:  # upstream failure
            return self._err(502, "Speech service error: %s" % type(e).__name__)
        if not audio:
            return self._err(502, "Speech service returned no audio (check that the text matches the voice language)")
        self._send(200, audio, "audio/mpeg")
