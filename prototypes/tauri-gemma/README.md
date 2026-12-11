# Ghost Gemma — Tauri prototype

A minimal Tauri (Rust) app that chats with **Gemma 4 running inside the app
process**. llama.cpp is compiled into the binary through the
[`llama-cpp-2`](https://crates.io/crates/llama-cpp-2) crate. There is no
Ollama, no `llama-server` and no Node.js.

It answers one question before deciding whether to rewrite Ghost AI in Rust:
can the model run in-process, with nothing else installed, and what does that
cost in app size, memory and speed?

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

Out of scope for this prototype: audio capture, Whisper, the overlay window
tricks (screen-share protection, click-through), presets, documents and
history.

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

## Run it (macOS)

Requirements: Rust (`curl https://sh.rustup.rs -sSf | sh`), Xcode Command Line
Tools and `brew install cmake`. llama.cpp is built from source on the first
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

Headless benchmark of the same engine (no window):

```bash
cargo run --release --bin bench -- ~/Library/Application\ Support/ghost-ai/llm-models/gemma-4-E2B-it.Q4_K_M.gguf
```

Tests (prompt format checked against Gemma 4's chat template, output parser,
model files):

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
| `src-tauri/src/main.rs` | Tauri commands: `list_models`, `download_model`, `cancel_download`, `chat` (streams `chat-event`), `stop`, `app_info` |
| `ui/` | Plain HTML/CSS/JS (no bundler) |

Why this works in Rust but not in Electron: Electron routes `malloc` through
Chromium's allocator, which aborts on llama.cpp's multi-GB buffers (see
"Built-in engine" in the repo's `AGENTS.md`). A Tauri app uses the system
WebView and the normal allocator, so the model can live in the app process.
