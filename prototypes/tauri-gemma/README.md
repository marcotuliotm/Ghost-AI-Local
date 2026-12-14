# Ghost Gemma — Tauri prototype

A minimal Tauri (Rust) app that chats with **Gemma 4 running inside the app
process** and **transcribes the call (system audio) and the microphone with
Whisper, also in-process**. llama.cpp and whisper.cpp are compiled into the
binary. There is no Ollama, no `llama-server`, no Node.js and no Chromium.

It answers two questions before deciding whether to rewrite Ghost AI in Rust:
can the model run in-process, with nothing else installed, and what does that
cost in app size, memory and speed? And can a native app capture system audio
without Chromium's `getDisplayMedia` loopback, which the Electron app relies
on?

## What it does

- Lists the Gemma 4 catalog (E2B / E4B / 12B, Q4_K_M — the same files as the
  Electron app's built-in engine) and downloads them from huggingface.co.
  Downloads show progress, can be canceled, and resume where they stopped
  (HTTP Range). The file size is checked before the model is used.
- Reuses models already downloaded by Ghost AI's built-in engine
  (`~/Library/Application Support/ghost-ai/llm-models` on macOS).
- Streams replies and shows the reasoning separately (the "Reasoning" toggle).
  Esc or the stop button cancels a reply. The status line shows load time,
  tokens/s and the app's memory.
- Keeps the model loaded between questions and reuses the KV cache for the
  shared conversation prefix, so follow-ups start right away. The model is
  unloaded after 10 idle minutes.
- Uses Metal on macOS; elsewhere it runs on the CPU.

- **Listen** panel: captures system audio (ScreenCaptureKit, macOS 13+),
  the microphone (CoreAudio through `cpal`) or both, and transcribes each
  phrase with Whisper (tiny / base / small, multilingual or English-only;
  English, Portuguese, Spanish or auto-detect). It uses the same voice-activity
  segmenter as the Electron app (`src/lib/segmenter.ts`, ported): a phrase
  closes on a ~700 ms pause or at 10 s. Transcription runs one phrase at a
  time, in spoken order, and the queue drops the oldest past 30. Level meters
  show each channel. **Suggest reply** sends the latest phrases to Gemma.
  Whisper models download from huggingface.co (`ggerganov/whisper.cpp`).

Out of scope for this prototype: echo filtering in "Both" mode, speaker
separation (A/B/C), Questions/Auto modes, the overlay window tricks
(screen-share protection, click-through), presets, documents and history.

## Results so far (Linux, 4-core CPU, no GPU, Gemma 4 E2B Q4_K_M)

Measured in a cloud VM, so on the CPU only. On an Apple Silicon Mac with
Metal, expect much faster generation. Nothing has been run on macOS yet.

| | |
|---|---|
| App binary (release, stripped) | 15 MB (Electron app: ~250 MB of Electron alone) |
| App memory, idle / with E2B loaded | 150 MB / 4.5 GB (3.2 GB of it is the memory-mapped model file) |
| Model load (file in disk cache / cold disk) | 1.8 s / ~90 s |
| First text, first question (incl. load) | 2.4 s |
| First text, follow-up (KV cache reused) | 0.3 s |
| Prompt / generation speed | ~55 / ~11.5 tokens/s |
| Reasoning on ("Is 91 prime?") | reasoning shown apart, ~300 tokens, then "No" |
| Stop | works mid-reply |

In the window (WebKitGTK under Xvfb), the model ran in the same process as the
WebView without the allocator crash that breaks Electron. Questions,
reasoning, the Models panel and a real download from huggingface.co (with
progress, then cancel, keeping the partial file) all worked.

## Listening results (same VM)

| | |
|---|---|
| Whisper base, load | ~0.13 s |
| Whisper base on CPU, English | 2–9x faster than real time (0.6–0.7 s per phrase) |
| Live microphone in the window (virtual PulseAudio mic playing a WAV) | phrases transcribed while listening; Stop finishes the last phrase; Suggest reply answered from the transcript in the same process |
| App memory, Gemma E2B + Whisper base loaded | ~4.9 GB |
| Errors without a device / on Linux for system audio | shown in the panel, nothing crashes |

**One ggml for both.** whisper.cpp and llama.cpp each ship their own copy of
ggml, and linking both (`whisper-rs` + `llama-cpp-2`) fails with duplicate
symbols. So `build.rs` compiles the vendored whisper.cpp 1.8.3
(`src-tauri/whisper.cpp/`, MIT) against the ggml that `llama-cpp-sys-2`
builds, and a small C shim (`ghost_whisper.cpp`) exposes what Rust needs. One
ggml, one Metal backend on macOS.

**Not tested on macOS yet:** the ScreenCaptureKit and CoreAudio code
type-checks for `aarch64-apple-darwin` but has never run. That is the point of
the test below.

## Run it (macOS)

Requirements: Rust (`curl https://sh.rustup.rs -sSf | sh`), Xcode Command Line
Tools (`xcode-select --install`; the full Xcode isn't needed) and
`brew install cmake`. `.cargo/config.toml` sets the macOS deployment target to
13.0 (ScreenCaptureKit audio), and `build.rs` adds the Command Line Tools'
Swift libraries to the link, which the ScreenCaptureKit crate only looks for in
a full Xcode. llama.cpp is built from source on the first
build, which takes a few minutes.

```bash
cd prototypes/tauri-gemma/src-tauri
cargo run --release            # opens the window
```

To get a `.app` / `.dmg`:

```bash
cargo install tauri-cli --version "^2"
cargo tauri build              # bundles into target/release/bundle/
```

### Test the system audio on a Mac (the risky part)

1. `cargo run --release`, open **Listen**, choose a Whisper model and click
   **Download** (base is ~140 MB), keep **System audio**, click **Start**.
2. macOS asks for **Screen Recording** permission. With `cargo run` the
   permission goes to your terminal app (Terminal, iTerm, VS Code…): allow it
   in System Settings > Privacy & Security > Screen & System Audio Recording,
   **quit and reopen the terminal**, and run again.
3. Play a YouTube video or join a call: phrases should appear in the
   transcript and the System meter should move. Try **Microphone** and
   **Both** too (the Microphone permission goes to the terminal as well).

The same thing without a window:

```bash
cargo run --release --bin listen -- --live system --seconds 60
cargo run --release --bin listen -- --live both --lang pt
cargo run --release --bin listen -- --file meeting.wav --gemma <model.gguf>
```

`--gemma` also loads Gemma in the same process and asks it for a reply to the
transcript. The packaged app (`cargo tauri build`) asks for the permissions
under its own name; `src-tauri/Info.plist` holds the usage descriptions.

Headless benchmark of the chat engine (no window):

```bash
cargo run --release --bin bench -- ~/Library/Application\ Support/ghost-ai/llm-models/gemma-4-E2B-it.Q4_K_M.gguf
```

Tests (prompt format checked against Gemma 4's chat template, output parser,
model files, segmenter, resampling, hallucination filter):

```bash
cargo test --release --lib
```

Set `GHOST_LLAMA_LOGS=1` to see llama.cpp's own logs.

## How it fits together

| File | What |
|------|------|
| `src-tauri/src/engine.rs` | One thread owns the model and its context. Requests are queued; prompt prefix reuse, sampling (temperature 1, top_k 64, top_p 0.95), stop, idle unload |
| `src-tauri/src/gemma.rs` | Gemma 4 prompt (`<\|turn>` / `<\|think\|>`) and the streaming parser for the `<\|channel>thought … <channel\|>` reasoning |
| `src-tauri/src/models.rs` | Catalog, model folders, resumable download |
| `src-tauri/src/capture.rs` | Microphone (`cpal`: CoreAudio / WASAPI / ALSA) and system audio (ScreenCaptureKit, macOS) → 16 kHz mono per channel |
| `src-tauri/src/segmenter.rs` | Energy VAD that cuts phrases (port of the Electron app's `segmenter.ts`) |
| `src-tauri/src/listen.rs` | Pipeline: segmenter per channel → serial Whisper queue → `ListenEvent`s |
| `src-tauri/src/whisper.rs` | Whisper catalog, model loading and transcription through the C shim, hallucination filter, resampling |
| `src-tauri/whisper.cpp/` | Vendored whisper.cpp 1.8.3 + `ghost_whisper.cpp` shim, compiled by `build.rs` against llama.cpp's ggml |
| `src-tauri/src/main.rs` | Tauri commands: `list_models`, `download_model`, `cancel_download`, `chat` (streams `chat-event`), `stop`, `app_info`, `whisper_models`, `download_whisper`, `start_listening` / `stop_listening` (stream `listen-event`) |
| `src-tauri/src/bin/listen.rs` | Headless listening check (file or live) |
| `ui/` | Plain HTML/CSS/JS (no bundler) |

Why this works in Rust but not in Electron: Electron routes `malloc` through
Chromium's allocator, which aborts on llama.cpp's multi-GB buffers (see
"Built-in engine" in the repo's `AGENTS.md`). A Tauri app uses the system
WebView and the normal allocator, so the model can live in the app process.
