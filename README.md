# Ghost AI

A local, anonymous AI assistant that runs entirely on your Mac. Real-time suggestions, audio transcription and screen analysis — zero cloud, zero telemetry.

![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-backend-000000?logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green)

---

## What it does

Ghost AI is a floating overlay that stays on top of your screen and helps during meetings, calls, interviews or any conversation. It captures audio, transcribes it locally with Whisper and answers with Gemma 4 running inside the app, without sending a byte to external servers.

### Key features

- **100% local and anonymous** — no telemetry, analytics or accounts. The only downloads are model files from huggingface.co, when you ask for them.
- **Built-in Gemma 4** — llama.cpp is compiled into the app (Metal on Apple silicon). Download a model in Settings and chat; nothing else to install. It reads screenshots too.
- **Live transcription** — microphone, system audio (meetings, calls, videos) or both, transcribed by whisper.cpp in the app.
- **Speaker separation** — your mic is "You"; the other side is split by voice into A / B / C (local speaker model). Click a label to rename it.
- **Suggestions** — Suggest reply, Auto (sends new text on a timer) and Questions (answers as soon as the other side asks something).
- **Meeting notes** — summary, decisions, action items with owners and open questions, saved as Markdown.
- **Screenshots** — full screen or a cropped region, analyzed by the model.
- **Documents** — add PDFs, text or Markdown (a CV, a job description, an agenda) and answers use them (keyword search, in the app).
- **Session history (opt-in)** — encrypted on disk, searchable, exportable as Markdown.
- **Prompt presets** — General, Technical interview, Sales call, Lecture/Class, or your own.
- **Overlay** — always on top (also over full-screen apps), hidden from screen sharing by default, compact mode, configurable global shortcuts.

---

## Requirements

- **macOS 13+** (system audio uses ScreenCaptureKit). Screenshots need **macOS 14+**.
- Apple silicon recommended: the built-in engine uses Metal.
- Memory: ~4–5 GB free for Gemma 4 E2B, more for E4B / 12B.

---

## Installation

### From the DMG

1. Open `Ghost AI_<version>_aarch64.dmg` and drag **Ghost AI** to **Applications**.
2. Open it from Applications. The app isn't signed with an Apple Developer certificate, so the first launch is blocked: right-click the app > **Open**, or go to **System Settings > Privacy & Security** and click **Open Anyway**.
3. The first-run setup checks the permissions and lets you pick a model.

The app lives in the menu bar (no Dock icon).

### From source

Requirements: Node 22, Rust (`curl https://sh.rustup.rs -sSf | sh`), the Xcode Command Line Tools (`xcode-select --install`; the full Xcode isn't needed) and `brew install cmake`. The first build compiles llama.cpp and whisper.cpp and takes a few minutes.

```bash
git clone https://github.com/marcotuliotm/Ghost-AI-Local.git
cd Ghost-AI-Local
npm install
npm run dev          # the app, with hot reload of the UI
npm run dist         # .app / .dmg in src-tauri/target/release/bundle/
```

With `npm run dev` the Microphone and Screen Recording permissions are asked for your terminal app: allow them, quit and reopen the terminal, and run again.

---

## Permissions

**System Settings > Privacy & Security:**

| Permission | Why | Needed for |
|---|---|---|
| **Microphone** | Your voice | Mic and Both |
| **Screen Recording** | System audio and screenshots | System, Both, screenshots |
| **Keychain** (asked once) | Key of the encrypted session history and documents | Save sessions, Documents |

---

## Using Ghost AI

### Models

- **Built-in:** Settings > **Built-in engine (llama.cpp)** > **Download** a Gemma 4 model (E2B is the lightest, E4B recommended with 16 GB of memory), then **Use**. Its image support downloads with it (or later with **Add image support**).

Whisper models (tiny ~78 MB, base ~148 MB, small ~488 MB) and the speaker model (~400 MB) download from huggingface.co only when you click **Download** (in the first-run setup, the audio bar, or after turning on **Speakers**). Nothing downloads on its own.

### Keyboard shortcuts

Defaults, all configurable in Settings > Shortcuts:

| Shortcut | Action |
|---|---|
| `Cmd+Shift+G` | Show / hide the overlay |
| `Cmd+Shift+S` | Screenshot of the screen under the pointer, analyzed |
| `Cmd+Shift+X` | Crop a region of the screen, analyzed |
| `Cmd+Shift+A` | Focus the chat input |
| `Cmd+Shift+M` | Compact mode |
| `Esc` | Stop the reply / cancel a crop |

### Audio

| Source | Captures |
|---|---|
| **Mic** | Your microphone |
| **System** | Desktop audio (meetings, calls, videos) |
| **Both** | Mic and system on separate channels; echo from your speakers is filtered |

Buttons: **Speakers** (A/B/C by voice), **Questions**, **Auto**, **Suggest reply**, **Summarize**, **Summary PT**, **Notes**, **Coach** (grammar review of what you said, with tips), **Save**, **Clear**. A dropped capture restarts by itself without losing the transcript. The Help panel (`?`) describes every button.

---

## How it works

```
Mic / system audio (cpal / ScreenCaptureKit, in Rust)
    │  16 kHz mono per channel
    ▼
Voice activity detection → phrases
    │
    ├─► whisper.cpp ──────────────► text
    └─► [Speakers] wavlm (tract) ─► voice embedding ─► A / B / C
    ▼
Transcript (You: … / A: …) + documents + chat
    ▼
Gemma 4 (llama.cpp, in the app)
```

The UI is React + TypeScript in the system WebView; the backend is Rust (Tauri 2). llama.cpp and whisper.cpp are compiled into the app against one ggml, sharing one Metal backend. See [`src-tauri/README.md`](src-tauri/README.md) for the internals.

---

## Troubleshooting

**"No model downloaded yet"** — click **Download a model** (it opens Settings > Built-in engine) and **Download** a Gemma 4 model.

**No system audio** — enable Ghost AI (or your terminal, in development) under **Screen Recording**, then quit and reopen the app.

**"Image support for this model isn't downloaded yet"** — Settings > Built-in engine > **Add image support**.

**Speakers split one person into two** — rename one label to the other's name to merge them, or lower **Speaker Separation** in Settings.

**`npm run dev` fails with "failed to run 'cargo metadata'"** (from source) — Rust isn't on the terminal's PATH. Run `source "$HOME/.cargo/env"` (or open a new terminal after installing rustup) and try again.

**Sessions from the old Electron version** — History > **Import** (macOS asks once for the Keychain item "ghost-ai Safe Storage"). Deleting an imported session also deletes the old version's copy of it.

---

## Privacy

- Inference (chat, transcription, speaker model, screenshots) runs on your Mac.
- Network: only huggingface.co, for model downloads you start. Nothing else, not even localhost.
- The UI can't reach the network (Content-Security-Policy), and the app runs no local server.
- Nothing is saved unless you turn on **Save sessions**; sessions are encrypted (AES-256-GCM, key in the Keychain) and never include screenshots.
- Documents you add are kept as text excerpts, encrypted the same way and readable by your user only.
- No telemetry, analytics, cookies, accounts or cloud sync.

---

## License

MIT
