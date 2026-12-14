# Ghost AI — Tauri app (migration in progress)

The Tauri (Rust) version of Ghost AI. It runs the **same React UI** as the
Electron app (`src/`), with a Rust backend in place of `electron/`:

- **Gemma 4 runs inside the app process** (llama.cpp compiled in, Metal on
  macOS). No Ollama and no `llama-server` needed. Ollama still works as an
  option, through the same model list.
- **Whisper runs inside the app process** too (whisper.cpp compiled in), and
  the app captures **system audio (ScreenCaptureKit)** and the **microphone**
  itself, so nothing depends on Chromium.
- **Gemma 4 reads screenshots** in the app too (llama.cpp's multimodal
  library with the model's vision projector), so screenshots need no Ollama.
- App size: ~16 MB (the Electron app ships ~250 MB of Electron alone).

The Electron app keeps working on `main` until this one has everything.

## Status (stage 5)

| Works | Not ported yet (shows "Not available in the Tauri version yet.") |
|---|---|
| Chat with the built-in Gemma 4 (streaming, reasoning, Stop, queue) | |
| Chat with a local Ollama (status, models, streaming, cloud models refused) | |
| Speakers mode: system-audio phrases labeled A/B/C by voice (same `wavlm-base-plus-sv` model as Electron, ~400 MB, run in Rust by tract; reuses the Electron app's download) | |
| Built-in model catalog: download / resume / cancel / delete | |
| Screenshots with the built-in Gemma 4: its vision projector (mmproj Q8_0, ~150–530 MB) downloads with the model, or later with "Add image support" | |
| Listening: Mic / System / Both, Whisper model + language, live interval | |
| A dropped capture restarts on its own (ScreenCaptureKit stop error; a microphone that stops delivering audio for 5 s), up to 3 times a minute | |
| Documents: .pdf / .txt / .md (PDF text read in Rust with `pdf-extract`), keyword + Ollama-embedding search, sent with each question | |
| Session history: one AES-256-GCM file per session, key in the Keychain (item "Ghost AI Sessions"); search, open, export, delete | |
| Importing the Electron app's sessions (History > Import): decrypts its safeStorage files with its Keychain password (macOS asks once), re-saves them in this app's format; imported ids aren't offered again | |
| Echo filter (Both), Questions, Auto, renaming speakers, notes, presets | |
| Settings (`settings.json`; reads the Electron app's on first run) | |
| Save .txt / .md (native dialog), copy | |
| Global shortcuts (configurable, "in use by another app", suspended while recording one) | |
| Menu-bar tray (shortcut labels, Show/Hide, Screenshot, Crop, Compact, Settings, Quit) | |
| Screenshots of the display under the pointer and crop (ScreenCaptureKit, **macOS 14+**), Ghost AI's own windows left out | |
| Compact mode (card at the window's top-right, traffic lights hidden), opacity, click-through | |
| Overlay level above full-screen apps on every Space; no Dock icon in the packaged app | |
| Onboarding permission checks (Screen Recording, microphone) and privacy panes | |

## Run it (macOS)

Requirements: Node 22, Rust (`curl https://sh.rustup.rs -sSf | sh`), Xcode
Command Line Tools (`xcode-select --install`; the full Xcode isn't needed)
and `brew install cmake`. llama.cpp and whisper.cpp are built from source on
the first build, which takes a few minutes.

```bash
npm install
npm run tauri:dev      # Vite (port 5174) + the Rust app, with hot reload of the UI
npm run tauri:build    # .app / .dmg in src-tauri/target/release/bundle/
```

Downloaded models are reused: the app looks for Gemma GGUFs in its own
folder (`~/Library/Application Support/com.ghost-ai.app/llm-models`) and in
the Electron app's (`~/Library/Application Support/ghost-ai/llm-models`).
Whisper models (ggml, ~78 MB tiny / ~148 MB base / ~488 MB small) download
from huggingface.co on first use, into `…/com.ghost-ai.app/whisper-models`.

**Permissions:** with `npm run tauri:dev` the Microphone and Screen Recording
permissions go to your terminal app. Allow them in System Settings > Privacy
& Security, **quit and reopen the terminal**, and run again. The packaged app
asks under its own name (`src-tauri/Info.plist` holds the usage texts).

Headless checks (no window):

```bash
cd src-tauri
cargo test --release --lib                                         # Rust unit tests
cargo run --release --bin listen -- --live system --seconds 60     # capture + Whisper
cargo run --release --bin listen -- --file a.wav,b.wav --speakers model.onnx   # + A/B/C by voice
cargo run --release --bin bench -- <path to gemma-4-E2B-it.Q4_K_M.gguf>
cargo run --release --bin bench -- <model.gguf> --image <model.mmproj.Q8_0.gguf> <picture.png>
```

Set `GHOST_LLAMA_LOGS=1` to see llama.cpp's own logs.

## How it fits together

The UI is unchanged: `src/main.tauri.tsx` installs `window.ghostAPI` from
`src/platform/tauri.ts` (the adapter) before rendering, so components and
hooks call the same API as on Electron. `vite.tauri.config.mts` builds the UI
with that entry into `dist-tauri/`.

| Piece | What |
|------|------|
| `src/platform/tauri.ts` | `GhostAPI` over Tauri commands and events. Ollama logic (local-URL check, cloud filter, stream parsing) stays in TypeScript; the built-in engine and audio go to Rust; unported features return an error |
| `src/hooks/useNativeAudioGraph.ts` | Same shape as `useAudioGraph`, driven by `nativeAudio` events: segments arrive already transcribed and go through AudioCapture's usual queue (echo filter, Questions, Auto) |
| `src/platform/tauriSessions.ts`, `tauriDocuments.ts` | Session history and documents with the same rules as `electron/sessions.ts` / `electron/documents.ts` (shared `src/lib/sessions.ts`, `src/lib/rag.ts`); files go through Rust |
| `src-tauri/src/vault.rs` | Encrypted session files (AES-256-GCM, key created in the Keychain on first use; nothing is saved without it) |
| `src-tauri/src/speaker.rs` | Speaker embeddings: wavlm-base-plus-sv ONNX run by tract (pure Rust) on a fixed 4 s window (short phrases repeated, long ones centered) |
| `src-tauri/src/legacy.rs` | Electron sessions: finding them, Chromium OSCrypt v10 decryption (PBKDF2-SHA1 + AES-128-CBC), the Keychain password, the imported-ids list |
| `src-tauri/src/docs.rs` | Reading picked documents (PDF text, UTF-8) and the index file |
| `src-tauri/src/main.rs` | Commands: settings, `local_http` / `local_http_stream` (Ollama), built-in models + `builtin_chat`, `whisper_load`, `audio_start` / `audio_stop`, save dialog, clipboard, window actions |
| `src-tauri/src/desktop.rs` | Window (visibility, opacity, compact mode, level), global shortcuts, tray, screenshots + the crop window, permissions |
| `src-tauri/src/macos.rs` | NSWindow calls Tauri has no API for, pointer location, Screen Recording / microphone permission, ScreenCaptureKit screenshot |
| `src-tauri/src/screen.rs` / `geometry.rs` | Screenshot encoding (downscale, JPEG preview, native-resolution crop); compact bounds and accelerator translation |
| `src/platform/CropOverlay.tsx` | The crop selection page: the same app page renders it in the window labeled "crop" |
| `src-tauri/src/http.rs` | HTTP to localhost only (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), no redirects, no proxy |
| `src-tauri/src/engine.rs` / `gemma.rs` | In-process Gemma 4: one thread owns the model, prompt-prefix reuse, sampling, stop, idle unload; prompt format and reasoning parser |
| `src-tauri/src/models.rs` | Gemma catalog, model folders, resumable huggingface.co downloads |
| `src-tauri/src/capture.rs` | Microphone (`cpal`) and system audio (ScreenCaptureKit, macOS 13+) → 16 kHz mono per channel |
| `src-tauri/src/segmenter.rs` / `listen.rs` | VAD (port of `src/lib/segmenter.ts`) → serial Whisper queue → `listen-event`s |
| `src-tauri/src/whisper.rs` + `whisper.cpp/` | Vendored whisper.cpp 1.8.3 + a C shim, compiled by `build.rs` against llama.cpp's ggml |

**One ggml for both.** whisper.cpp and llama.cpp each ship their own ggml,
and linking both (`whisper-rs` + `llama-cpp-2`) fails with duplicate
symbols. `build.rs` compiles whisper.cpp against the ggml `llama-cpp-sys-2`
builds: one ggml, one Metal backend.

**Why this works in Rust but not in Electron:** Electron routes `malloc`
through Chromium's allocator, which aborts on llama.cpp's multi-GB buffers.
A Tauri app uses the system WebView and the normal allocator.

**macOS linking with Command Line Tools only:** `.cargo/config.toml` sets the
deployment target to 13.0 (ScreenCaptureKit audio), and `build.rs` adds the
Command Line Tools' Swift libraries to the link.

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
On a Mac (prototype): system audio, microphone and Both transcribed live.
