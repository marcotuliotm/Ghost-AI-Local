# Ghost AI — Rust backend (Tauri 2)

The React UI (`src/`) runs in the system WebView; everything else is here:

- **Gemma 4 runs inside the app process** (llama.cpp compiled in, Metal on
  macOS), screenshots included (llama.cpp's multimodal library with the
  model's vision projector). There is no Ollama and no local server: the app
  opens connections only to download the models the user asks for.
- **Whisper runs inside the app process** too (whisper.cpp compiled in), and
  the app captures **system audio (ScreenCaptureKit)** and the **microphone**
  itself.
- **Speakers mode** runs the `wavlm-base-plus-sv` speaker model with tract
  (pure Rust).
- App size: ~16 MB (the old Electron app shipped ~250 MB of Electron alone).

This replaced the Electron app; History > Import reads the sessions it saved.

## Run it (macOS)

Requirements: Node 22, Rust (`curl https://sh.rustup.rs -sSf | sh`), Xcode
Command Line Tools (`xcode-select --install`; the full Xcode isn't needed)
and `brew install cmake`. llama.cpp and whisper.cpp are built from source on
the first build, which takes a few minutes.

```bash
npm install
npm run dev     # Vite (port 5174) + the Rust app, with hot reload of the UI
npm run dist    # .app / .dmg in src-tauri/target/release/bundle/
```

Downloaded models are reused: the app looks for Gemma GGUFs in its own
folder (`~/Library/Application Support/com.ghost-ai.app/llm-models`) and in
the Electron app's (`~/Library/Application Support/ghost-ai/llm-models`).
Whisper models (ggml, ~78 MB tiny / ~148 MB base / ~488 MB small) download
from huggingface.co on first use, into `…/com.ghost-ai.app/whisper-models`.

**Permissions:** with `npm run dev` the Microphone and Screen Recording
permissions go to your terminal app. Allow them in System Settings > Privacy
& Security, **quit and reopen the terminal**, and run again. The packaged app
asks under its own name (`src-tauri/Info.plist` holds the usage texts).

Headless checks (no window):

```bash
cd src-tauri
cargo test --release --lib                                         # Rust unit tests
cargo test --release --test pdf_worker                             # PDF worker (needs ../dist: npm run build)
cargo run --release --bin listen -- --live system --seconds 60     # capture + Whisper
cargo run --release --bin listen -- --file a.wav,b.wav --speakers model.onnx   # + A/B/C by voice
cargo run --release --bin bench -- <path to gemma-4-E2B-it.Q4_K_M.gguf>
cargo run --release --bin bench -- <model.gguf> --image <model.mmproj.Q8_0.gguf> <picture.png>
```

Set `GHOST_LLAMA_LOGS=1` to see llama.cpp's own logs.

## How it fits together

`src/main.tsx` installs `window.ghostAPI` from `src/platform/tauri.ts` (the
adapter) before rendering, so components and hooks only know the `GhostAPI`
interface (`src/types.ts`). `vite.config.mts` builds the UI into `dist/`,
which Tauri bundles.

| Piece | What |
|------|------|
| `src/platform/tauri.ts` | `GhostAPI` over Tauri commands and events: chat, audio, sessions, documents and files all go to Rust |
| `src/hooks/useNativeAudioGraph.ts` | Capture driven by `nativeAudio` events: phrases arrive transcribed and labeled (speaker, question, echo retraction) |
| `src-tauri/src/sessions.rs` | Session history: sanitizing (no screenshots or reasoning on disk), search with snippets, Markdown export, deleted-this-run ids, Electron import |
| `src-tauri/src/vault.rs` | Encrypted session files (AES-256-GCM, key created in the Keychain on first use; nothing is saved without it) |
| `src-tauri/src/settings.rs` | `settings.json`: atomic, mode 0600 in a 0700 folder, JSON object of at most 1 MB; a damaged file is kept as `settings.damaged.json` and the defaults apply |
| `src-tauri/src/speaker.rs` | Speaker embeddings: wavlm-base-plus-sv ONNX run by tract (pure Rust) on a fixed 4 s window (short phrases repeated, long ones centered) |
| `src-tauri/src/legacy.rs` | Sessions saved by the old Electron app: finding them, Chromium OSCrypt v10 decryption (PBKDF2-SHA1 + AES-128-CBC), the Keychain password, the imported-ids list |
| `src-tauri/src/docs.rs` / `documents.rs` | Reading picked documents (PDF text, UTF-8); chunking, the index file and keyword search (BM25) |
| `src-tauri/src/pdf.rs` | PDF text read by a worker process (the app started with `--read-pdf-from-stdin`), stopped above 1 GB of memory or 60 s |
| `src-tauri/src/main.rs` | Commands: settings, built-in models + `builtin_chat`, `whisper_load`, `audio_start` / `audio_stop`, sessions, documents, save dialog, clipboard, window actions |
| `src-tauri/src/desktop.rs` | Window (visibility, opacity, compact mode, level), global shortcuts, tray, screenshots + the crop window, permissions |
| `src-tauri/src/macos.rs` | NSWindow calls Tauri has no API for, pointer location, Screen Recording / microphone permission, ScreenCaptureKit screenshot |
| `src-tauri/src/screen.rs` / `geometry.rs` | Screenshot encoding (downscale, JPEG preview, native-resolution crop); compact bounds and accelerator translation |
| `src/platform/CropOverlay.tsx` | The crop selection page: the same app page renders it in the window labeled "crop" |
| `src-tauri/src/markdown.rs` | Replies as safe HTML (pulldown-cmark, no links/images/raw HTML) with a small code highlighter |
| `src-tauri/src/navigation.rs` | The pages the windows may show (the bundled app only) |
| `src-tauri/src/engine.rs` / `gemma.rs` | In-process Gemma 4: one thread owns the model, prompt-prefix reuse, sampling, stop, idle unload; prompt format and reasoning parser |
| `src-tauri/src/models.rs` | Gemma catalog, model folders, resumable huggingface.co downloads |
| `src-tauri/src/capture.rs` | Microphone (`cpal`) and system audio (ScreenCaptureKit, macOS 13+) → 16 kHz mono per channel |
| `src-tauri/src/segmenter.rs` / `listen.rs` | VAD → serial Whisper queue → `listen-event`s |
| `src-tauri/src/diarize.rs` | Each phrase's speaker (voice clustering A/B/C), mic echo in Both mode (dropped or retracted) and question flag |
| `src-tauri/src/whisper.rs` + `whisper.cpp/` | Vendored whisper.cpp 1.8.3 + a C shim, compiled by `build.rs` against llama.cpp's ggml |

**One ggml for both.** whisper.cpp and llama.cpp each ship their own ggml,
and linking both (`whisper-rs` + `llama-cpp-2`) fails with duplicate
symbols. `build.rs` compiles whisper.cpp against the ggml `llama-cpp-sys-2`
builds: one ggml, one Metal backend.

**Why Tauri:** Electron routes `malloc` through Chromium's allocator, which
aborts on llama.cpp's multi-GB buffers, so the Electron app had to run
llama.cpp as a separate `llama-server`. A Tauri app uses the system WebView
and the normal allocator, so the models run in the app process.

**macOS linking with Command Line Tools only:** `.cargo/config.toml` sets the
deployment target to 13.0 (ScreenCaptureKit audio), and `build.rs` adds the
Command Line Tools' Swift libraries and `libclang_rt.osx.a` (for ggml-metal's
`@available` checks) to the link.

## Measured (Linux VM, 4-core CPU, no GPU, Gemma 4 E2B Q4_K_M)

| | |
|---|---|
| App memory, idle / Gemma E2B loaded / + Whisper base | 150 MB / 4.5 GB / 4.9 GB |
| Model load (file in disk cache) | 1.8 s |
| First text, first question / follow-up | 2.4 s / 0.3 s |
| Generation | ~11.5 tokens/s (CPU only; much faster with Metal) |
| Whisper base, English | 2–9x faster than real time |

Checked in the window (WebKitGTK under Xvfb) with the React UI: chat with the
built-in Gemma, live microphone transcription (virtual mic), Suggest reply
from the transcript, Stop with the "Generate notes?" offer, settings saved.
On a Mac: the packaged app (DMG) with system audio, Both, shortcuts,
screenshots with Gemma, speakers and the Electron session import.
