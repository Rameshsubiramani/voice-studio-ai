# Voice Studio AI

Free text-to-speech web app: **Tamil, Hindi, English and 40+ more languages**, with voice, speed and pitch controls and MP3 / WAV download.

Two engines:

| Engine | Languages | Output | Where it runs |
|---|---|---|---|
| **Cloud neural voices** (default) | 140+ locales incl. Tamil (India, Sri Lanka, Malaysia, Singapore), Hindi, English (14 regions) and many more | MP3 | A Vercel Python serverless function (`api/tts.py`) using [edge-tts](https://github.com/rany2/edge-tts). No API key, no account. |
| **On-device Kokoro** | English (American and British voices) | WAV | Entirely in your browser (WebGPU, or WASM on CPU) using [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M). Text never leaves your device. |

## Credits and licences

This project is a fork of **[rhulha/StreamingKokoroJS](https://github.com/rhulha/StreamingKokoroJS)** by Rene Hulha, licensed under the **Apache License 2.0** (see `LICENSE`). The in-browser Kokoro engine (`worker.js`, `kokoro.js`, `phonemize.js`, `semantic-split.js`, `voices.js`, bundled `transformers.min.js` and `phonemizer.min.js`) comes from that project. The original streaming-to-speakers / save-to-disk UI was replaced by the new interface, the cloud engine and a download-anywhere workflow.

- Kokoro-82M model by [hexgrad](https://github.com/hexgrad/kokoro) (Apache-2.0), ONNX build by onnx-community.
- [edge-tts](https://github.com/rany2/edge-tts) by rany2 (LGPL-3.0), used unmodified as a dependency.
- Transformers.js by Hugging Face (Apache-2.0).

## Run locally

```bash
git clone https://github.com/Rameshsubiramani/voice-studio-ai && cd voice-studio-ai
pip install edge-tts
# static files + the API route
python -m http.server 8000      # on-device engine only
# or:  npm i -g vercel && vercel dev      # both engines
```

## Deploy to Vercel

Import the repo in Vercel (framework preset "Other"). `requirements.txt` and `vercel.json` are all that is needed; there is no build step and no environment variable.

## Known limits

- Cloud voices rely on Microsoft's unofficial read-aloud service via `edge-tts`. It is free and needs no key but has no SLA and can change or rate-limit without notice. Your text is sent to that service through the server.
- The cloud route accepts up to 3,000 characters per request; the page splits long text automatically (about 20,000 characters total).
- Kokoro has no Tamil or Hindi support in the browser (its in-browser phonemizer is English only), so those use the cloud engine.
- First use of the on-device engine downloads the model (about 90 MB on WASM, about 300 MB on WebGPU). WebGPU needs a recent Chrome or Edge; other browsers fall back to slower CPU/WASM.
- Voice cloning is not included.
