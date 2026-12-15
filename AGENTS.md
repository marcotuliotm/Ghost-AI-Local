# AGENTS.md - Ghost AI Project Guide

## Project Overview

Ghost AI is a **100% local, anonymous AI assistant** built as a macOS overlay app (Tauri 2: React UI in the system WebView, Rust backend). It provides real-time suggestions during conversations, meetings, and interviews. Zero cloud, zero telemetry — Gemma 4 (llama.cpp), Whisper (whisper.cpp) and the speaker model run inside the app process; Ollama on localhost is an optional second model source.

The app replaced an Electron version (removed). The only thing kept from it is **History > Import** (`src-tauri/src/legacy.rs`), which reads the sessions it saved.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Tauri 2.13 (`src-tauri/`, Rust); system WebView (WKWebView on macOS) |
| Frontend | React 18 + TypeScript 5 |
| Bundler | Vite 6 (`vite.config.mts`, output `dist/`, bundled by Tauri) |
| Styling | TailwindCSS 3 |
| LLM | Built-in: llama.cpp via the `llama-cpp-2` crate (=0.1.161, `metal` + `mtmd` on macOS) running Gemma 4 GGUFs, in process. Optional: Ollama on localhost (default model name `gemma4:latest`) |
| Speech-to-Text | whisper.cpp 1.8.3 (vendored in `src-tauri/whisper.cpp/`, compiled by `build.rs` against llama.cpp's ggml); ggml models tiny/base/small and `.en` variants |
| Speaker ID (diarization) | `Xenova/wavlm-base-plus-sv` `onnx/model.onnx` run by `tract-onnx` (pure Rust) |
| Audio capture | ScreenCaptureKit (`screencapturekit` crate, system audio, macOS 13+) and `cpal` (microphone) |
| Settings persistence | `<app data>/settings.json` (`settings_load` / `settings_save`) |
| Package manager | npm + cargo |
| Build/Dist | `tauri build` (.app + .dmg, macOS) |

## Project Structure

```
Ghost-AI-Local/
├── src/                      # React UI
│   ├── App.tsx               # Root component, view routing (overlay | settings | help | compact | onboarding | documents | history)
│   ├── main.tsx              # Entry: installs window.ghostAPI (platform/tauri.ts), renders App (or CropOverlay in the "crop" window)
│   ├── types.ts              # All TypeScript interfaces (GhostAPI, Settings, ChatMessage, etc.)
│   ├── platform/
│   │   ├── tauri.ts          # GhostAPI over Tauri commands/events; Ollama protocol (local URL only) in TS
│   │   ├── tauriDocuments.ts # Documents store (chunk, embed via Ollama, rank); file IO in Rust (docs.rs)
│   │   └── CropOverlay.tsx   # Crop selection page (window labeled "crop")
│   ├── components/
│   │   ├── Overlay.tsx       # Main UI: chat, quick actions, audio, save, welcome screen
│   │   ├── AudioCapture.tsx  # Audio UI: source/Speakers/Questions/Auto controls, transcript (renamable speakers), action buttons; wires the audio hooks
│   │   ├── ChatInput.tsx     # Text input with send / Stop (Esc) and queued count
│   │   ├── DocumentsPanel.tsx # Documents for retrieval: add / on-off / remove, semantic-search status
│   │   ├── HistoryPanel.tsx  # Saved sessions: Save sessions toggle, search, open, Export .md, delete, Import (Electron sessions)
│   │   ├── CompactView.tsx   # Compact mode card: latest suggestion, click-through, drag/expand toolbar
│   │   ├── Markdown.tsx      # Reply rendering: GFM + highlighted code, no links/images/HTML
│   │   ├── MessageBubble.tsx # Chat message: Markdown reply, collapsible reasoning, copy, Save .md on meeting notes
│   │   ├── BuiltInModels.tsx # Built-in engine: Gemma 4 catalog, download progress/cancel, Use, Delete, Add image support
│   │   ├── Onboarding.tsx    # First-run setup: model (built-in or Ollama), mic / Screen Recording, Whisper download
│   │   ├── ShortcutRecorder.tsx # Click-and-press recorder for a global shortcut
│   │   ├── Settings.tsx      # Settings panel (model, context window, preset editor, appearance, Whisper model/language, transcription)
│   │   └── HelpPanel.tsx     # Help reference (shortcuts, buttons, descriptions)
│   ├── hooks/
│   │   ├── useGhostAI.ts     # Core hook: chat streaming, settings, connection check, token-budgeted history
│   │   ├── useTranscriptContext.ts # Progressive transcript summary → per-request context
│   │   ├── useNativeAudioGraph.ts # Capture driven by ghostAPI.nativeAudio: phrases arrive transcribed (+ speaker embedding)
│   │   ├── useAudioGraph.ts  # Web Audio capture (AudioWorklet + VAD) — used only when ghostAPI has no nativeAudio (tests)
│   │   ├── useTranscriptionQueue.ts # Serial segment queue (spoken order, drops oldest past 30)
│   │   ├── useDiarization.ts # Speakers mode: embedding model + clustering → You / A / B / C / Other
│   │   ├── useAutoSend.ts    # Auto timer: sends only the new text, retries when declined
│   │   ├── useSessionHistory.ts # Saves the current session (debounced, after streaming) while saveSessions is on
│   │   ├── useLlamaCpp.ts    # Built-in models: installed list, downloads, actions, image support
│   │   └── useWhisper.ts     # Whisper model load/status/progress, model/language, reload detection
│   ├── lib/                  # Pure logic (each with *.test.ts)
│   │   ├── compact.ts        # Compact window bounds (top-right anchored, kept in the work area)
│   │   ├── window.ts         # Main window size/min size, toolbar height, traffic-light position, default bounds
│   │   ├── audio.ts          # AudioWorklet source/loader, 16 kHz resampling, silence/hallucination filters
│   │   ├── context.ts        # Token estimates, history budget, transcript delta/tail, compaction planning
│   │   ├── diarization.ts    # SpeakerClusterer (online cosine clustering of voice embeddings)
│   │   ├── echo.ts           # Echo detection for Both mode (word-overlap similarity, EchoFilter)
│   │   ├── filename.ts       # AI-generated file names (shared by every Save), session titles + date stamps
│   │   ├── notes.ts          # Meeting notes: prompt, budget fitting, Markdown export
│   │   ├── onboarding.ts     # Setup steps (required vs optional) from model/permission/Whisper state
│   │   ├── ollama.ts         # Local-URL check, cloud-model detection, stream-line parsing
│   │   ├── presets.ts        # Built-in prompt presets, CRUD, merge/validation, {{transcript}} filling
│   │   ├── llamacpp.ts       # Built-in engine: Gemma 4 catalog, `llama.cpp/` model names, message conversion, stream parsing
│   │   ├── rag.ts            # Retrieval: chunking, BM25 + embedding hybrid ranking, budget fitting, prompt
│   │   ├── questions.ts      # isQuestion heuristic (EN/PT/ES) for Questions mode
│   │   ├── screenshot.ts     # Native (Retina) capture size, downscale for full screenshots
│   │   ├── segmenter.ts      # Energy VAD (ported to src-tauri/src/segmenter.rs; keep both in sync)
│   │   ├── sessions.ts       # Session history: types, quick/AI titles (sanitizing, search and export are in sessions.rs)
│   │   ├── settings.ts       # mergeSettings(): stored settings over DEFAULT_SETTINGS
│   │   ├── shortcuts.ts      # Default/validated global shortcuts, key-event recording, labels
│   │   ├── transcript.ts     # TranscriptSegment, merging, formatting with speaker names, echo retraction
│   │   └── whisper.ts        # Whisper models (ids, ggml sizes) and languages
│   └── styles/globals.css    # TailwindCSS + custom glass/animation styles
├── src-tauri/                # Rust backend — see src-tauri/README.md for the module table
│   ├── src/main.rs           # App setup, state, commands (settings, HTTP, built-in models/chat, Whisper, speaker, audio, sessions, docs, files)
│   ├── src/desktop.rs        # Window (visibility, opacity, compact, level), shortcuts, tray, screenshots + crop, permissions
│   ├── src/macos.rs          # NSWindow calls, pointer, permissions, ScreenCaptureKit screenshot
│   ├── src/engine.rs, gemma.rs, models.rs   # In-process Gemma 4, prompt format/reasoning parser, catalog + downloads
│   ├── src/capture.rs, segmenter.rs, listen.rs, whisper.rs, speaker.rs # Audio → phrases → text (+ embeddings)
│   ├── src/vault.rs, legacy.rs, docs.rs, http.rs, screen.rs, geometry.rs
│   ├── src/bin/listen.rs, bench.rs # Headless checks (capture + Whisper + speakers; Gemma benchmark)
│   ├── whisper.cpp/          # Vendored whisper.cpp + C shim
│   ├── build.rs              # whisper.cpp against llama.cpp's ggml; macOS link fixes (Swift libs, libclang_rt)
│   ├── tauri.conf.json, tauri.macos.conf.json, Info.plist, capabilities/
│   └── .cargo/config.toml    # macOS deployment target 13.0
├── vite.config.mts           # Vite: React, `@` alias, dev server 127.0.0.1:5174, output dist/
├── vitest.config.ts
├── tsconfig.json
├── tailwind.config.js, postcss.config.js
├── package.json
└── index.html
```

## Commands

```bash
npm run dev        # The app: Vite on 127.0.0.1:5174 + the Rust app (tauri dev), UI hot reload
npm run build      # tsc + vite build (the UI into dist/) — run by `tauri build` and by CI
npm run dist       # tauri build: .app + .dmg in src-tauri/target/release/bundle/ (dist:mac is an alias)
npm test           # Vitest (UI and TS logic)
cd src-tauri && cargo test --release --lib   # Rust unit tests
```

macOS needs Node 22, Rust, the Xcode Command Line Tools and `cmake`; the first Rust build compiles llama.cpp and whisper.cpp (a few minutes). On Linux the app builds and runs (WebKitGTK, CPU only) without system-audio capture or screenshots — useful for tests under Xvfb.

**Build verification**: run `npm run build` and `npm test` after UI changes; `cargo test --release --lib` (and `cargo build --release`) after Rust changes. Code under `#[cfg(target_os = "macos")]` isn't compiled on Linux — type-check it for `aarch64-apple-darwin` when you can, and say when it hasn't run on a Mac.

## Architecture

### Process model

```
┌──────────────────────────────┐   invoke / events    ┌────────────────────────────────────┐
│ WebView (React + Vite)       │◄────────────────────►│ Rust (src-tauri/src)               │
│  src/App.tsx, components,    │  @tauri-apps/api     │  - Gemma 4 (llama.cpp, Metal)      │
│  hooks                       │                      │  - Whisper (whisper.cpp)           │
│  window.ghostAPI             │                      │  - Speaker model (tract)           │
│   = src/platform/tauri.ts    │                      │  - Audio capture (SCK / cpal)      │
│     (Ollama protocol in TS)  │                      │  - localhost HTTP (Ollama)         │
│                              │                      │  - Window, tray, shortcuts,        │
│                              │                      │    screenshots, permissions        │
│                              │                      │  - Files: settings, sessions       │
│                              │                      │    (encrypted), documents, saves   │
└──────────────────────────────┘                      └────────────────────────────────────┘
```

Components and hooks only use the `GhostAPI` interface (`src/types.ts`); `src/platform/tauri.ts` implements it. Tests mock it in `src/__tests__/setup.ts`.

### Data Flow

1. **Chat**: User input -> `useGhostAI.sendMessage()` (queued if a reply is streaming) -> `ghostAPI.ollamaChatStream({ requestId, ... })`. A model named `llama.cpp/<file>` goes to `builtin_chat` (Rust engine, chunks on `builtin-chunk`); any other goes to Ollama via `local_http_stream` (lines on `http-line`, parsed in TS). Chunks `{ requestId, content, thinking }` reach the reply; the call resolves with the final `{ content, thinking, aborted?, done_reason }`. `stream_abort` stops either
2. **Audio**: `audio_start` (source, Whisper model, language, interval) -> Rust captures each channel (ScreenCaptureKit / cpal) -> 16 kHz mono -> VAD segmenter (`segmenter.rs`) -> serial Whisper queue -> with Speakers on, system phrases also get a wavlm embedding -> `listen-event` `{ type: 'segment', channel, text, embedding? }` -> `useNativeAudioGraph` -> AudioCapture's queue (`processSegment` skips Whisper when `text` is set; echo filter, diarization, Questions, Auto) -> transcript
3. **Screenshot**: Global shortcut, tray or button -> `screenshot_capture` / `screenshot_crop` (display under the pointer, ScreenCaptureKit, macOS 14+, Ghost AI's windows excluded) -> full screenshot downscaled to 1920px long edge / crop cut from the native image -> data URL -> sent with an analysis prompt (built-in Gemma needs its vision projector)
4. **Settings**: on startup `useGhostAI` calls `settingsLoad` -> `mergeSettings(DEFAULT_SETTINGS, stored)`; every later change is written back with `settingsSave`
5. **Meeting notes**: Notes button (or the offer after Stop) -> `Overlay` builds the request from `useTranscriptContext().getContext()` via `buildMeetingNotesRequest` -> `sendMessage(..., { systemPrompt, standalone: true, kind: 'notes' })` streams the Markdown into the chat -> **Save .md** on that reply -> `saveConversation` with `format: 'md'` (`save_text_file`, native dialog)

### Tauri commands and events

Commands (`invoke`, registered in `src-tauri/src/main.rs`):

| Command | Purpose |
|---------|---------|
| `settings_load` / `settings_save` | Raw stored settings object (the UI merges/validates) |
| `local_http` / `local_http_stream` / `stream_abort` | HTTP to localhost only (Ollama): no redirects, no proxy, host names pinned to loopback (no DNS); only `GET /api/tags`, `GET /api/version`, `POST /api/chat`, `POST /api/embed`, and never a cloud model (`http::check_ollama`); streamed lines on `http-line`; abort by request id (also stops `builtin_chat`) |
| `builtin_list` / `builtin_download` / `builtin_cancel` / `builtin_delete` | Built-in Gemma models: installed (with `vision`), resumable downloads from huggingface.co (`llamacpp-progress`), image-support (mmproj) downloads |
| `builtin_chat` | In-process Gemma 4 chat (Ollama-style messages + `images`); chunks on `builtin-chunk` |
| `whisper_load` / `whisper_status` | Load a Whisper model from `WHISPER_MODELS`. Downloads (with `whisper-progress`) only with `allowDownload: true` (the user's Download click); otherwise a missing model answers `missing` |
| `speaker_load` / `speaker_status` | Speaker model (reuses the Electron download). Downloads (with `embed-progress`) only with `allowDownload: true`; otherwise `missing` |
| `audio_start` / `audio_stop` | Capture + transcription; phrases and status on `listen-event` |
| `save_text_file` | Native save dialog + write (.txt / .md) |
| `copy_text` | Native clipboard |
| `sessions_status` / `sessions_save` / `sessions_search` / `sessions_get` / `sessions_markdown` / `sessions_delete` / `sessions_delete_all` | Session history (`sessions.rs`: sanitizing, deleted-this-run ids, search, Markdown export) over the encrypted files (`vault.rs`) |
| `sessions_legacy_scan` / `sessions_legacy_import` | Electron session import (count; decrypt with the Keychain password, save sanitized, remember imported ids) |
| `docs_pick` / `docs_index_load` / `docs_index_save` | File picker + text extraction (PDF via `pdf-extract`), the documents index file |
| `window_action` | hide / quit / move / resize / ignore mouse / content protection |
| `app_info` | Memory, uptime and GPU backend (diagnostics) |
| `set_opacity` / `set_compact_mode` | Window opacity; compact card on/off (saves and restores bounds) |
| `shortcuts_update` / `shortcuts_suspend` | Register `settings.shortcuts` (returns `failed`); pause while recording one |
| `screenshot_capture` / `screenshot_crop` / `crop_preview` / `crop_finish` | Full screenshot; crop window flow |
| `permission_status` / `request_mic_permission` / `open_privacy_settings` | Onboarding permissions (fixed privacy-pane URLs) |

Events to the UI: `builtin-chunk`, `http-line`, `listen-event`, `llamacpp-progress`, `whisper-progress`, `embed-progress`, `screenshot-captured`, `focus-input`, `toggle-compact`, `open-settings`, `overlay-visibility`.

### Key Interfaces (src/types.ts)

```typescript
interface Settings {
  ollamaBaseUrl: string        // default: 'http://localhost:11434'
  selectedModel: string        // default: 'gemma4:latest'
  opacity: number              // window opacity 0-1 (default 0.9)
  fontSize: number             // body text size in px, scales the whole UI (default 13, kept within 11-17)
  transcriptionInterval: number // max speech-segment length in seconds 3-30 (default 10), live
  speakerThreshold: number     // cosine-similarity threshold for speaker separation 0.5-0.95 (default 0.85)
  contextLength: number        // Ollama num_ctx sent with every chat request (default 8192)
  whisperModel: string         // Hugging Face id from WHISPER_MODELS (default 'onnx-community/whisper-base')
  transcriptionLanguage: string // 'auto' | 'english' | 'portuguese' | ... (default 'english'); replaced the legacy `language`
  presets: Preset[]            // built-ins first (General, Technical interview, Sales call, Lecture/Class), then user presets
  activePresetId: string       // default 'general'
  reasoning: boolean           // default true: thinking models reason (shown above the reply); false sends think: false
  shortcuts: Shortcuts         // { toggleOverlay, screenshot, cropScreenshot, focusInput, compactMode } as accelerators
  hideFromScreenShare: boolean // default true: setContentProtection on the overlay
  onboardingCompleted: boolean // first-run setup done/skipped; true for anyone with older saved settings
  embeddingModel: string       // Ollama embedding model for documents (default 'nomic-embed-text'; keyword search when not installed)
  saveSessions: boolean        // default false: keep transcript + chat + notes in session history (<app data>/sessions)
}

interface Preset {
  id: string
  name: string
  systemPrompt: string         // system prompt for every chat request
  suggestReplyPrompt: string   // template used by Suggest Reply / Auto; '{{transcript}}' is replaced at call time
  quickActions: { label: string; prompt: string }[] // chat quick-action pills
}

interface ChatMessage {
  id: string                   // crypto.randomUUID()
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  isStreaming?: boolean        // true while assistant response is streaming
  screenshot?: string          // base64 dataURL if screenshot attached
  thinking?: string            // the model's reasoning (thinking models), shown collapsible
  stopped?: boolean            // generation stopped by the user (partial reply kept)
  kind?: 'notes'               // meeting-notes reply (bubble offers Save .md)
  sources?: string[]           // documents whose excerpts went with the request ("From: …" under the reply)
  notice?: string              // why a reply is incomplete / answered without reasoning (shown under it)
}
```

## Critical Technical Decisions

### Audio capture structure
`AudioCapture.tsx` is the UI; the work is in hooks. In the app, `useNativeAudioGraph` (driven by `ghostAPI.nativeAudio`: `audio_start` / `audio_stop`, `listen-event`s with phrases already transcribed in Rust, level, duration, restarts) emits segments to `useTranscriptionQueue` (serial, spoken order), whose processor (`processSegment` in the component) skips Whisper when the segment carries `text`, filters silence/hallucinations and echo, labels the speaker (`useDiarization`) and appends to the transcript. `useAutoSend` owns the Auto timer. The component keeps the transcript in state and mirrors it in refs (`updateSegments`) so the queue and the timers read the latest text without waiting for a re-render. Pure pieces live in `src/lib/` (`audio`, `transcript`, `diarization`, `echo`, `questions`, `segmenter`). `useAudioGraph` (Web Audio + AudioWorklet + `SpeechSegmenter` + `whisperTranscribe`) only runs when the `GhostAPI` has no `nativeAudio` — the tests' mock; the app always has it.

### Speaker diarization (hybrid: channel + voice clustering)
"Speakers" mode labels who is talking. It combines two signals:
1. **Channel separation** — mic and system audio go through separate segmenters, so each segment has one channel. Mic = "You"; system = the other side.
2. **Voice clustering (A/B/C)** — each system-audio phrase is embedded in Rust by a local speaker model (`Xenova/wavlm-base-plus-sv` `onnx/model.onnx`, ~400 MB, run by tract in `speaker.rs` on a fixed 4 s window: short phrases repeated, long ones centered — tract can't plan this graph with a symbolic length) and the L2-normalized embedding arrives with the segment (`useDiarization.labelFor(channel, audio, precomputed)`). The embedding is clustered online by `SpeakerClusterer` (`src/lib/diarization.ts`, cosine similarity = dot product, threshold = `settings.speakerThreshold` read live); new speakers get the next letter (A, B, C…).

The transcript is stored as `TranscriptSegment[] = { speaker, text }` (consecutive same-speaker segments merge). If the embedding model isn't ready or fails, system speech falls back to the label "Other" (channel-only) — it never crashes. Clustering granularity is one label per segment, so speakers that overlap within a segment share a label; the **Speaker Separation** setting (default 0.85) is the accuracy knob — higher separates more speakers, lower merges similar voices.

**Renaming speakers:** clicking an A/B/C/Other chip opens an inline name field (Enter saves, Esc cancels, empty restores the label; "You" can't be renamed). Names (`speakerNames`) are applied when formatting (`formatSegments(segments, names)`), so the formatted string (`You: … / Maria: …`) that goes to Ollama, notes and saved files uses them retroactively. `onTranscriptChange(text, speakers)` also hands the parent the displayed speaker list, which `Overlay` passes to `buildMeetingNotesRequest` for action-item owners. Prompts describe labels generically ("You" is the user; any other label — a name, or A/B/C/Other — is another participant). Only the clicked chip turns into the input (one per label would steal focus from each other and close the rename at once). **Merging:** renaming a label to a name another label already shows (case-insensitive) or to that label's letter ("B") merges them — one person the clustering split in two: `mergeSpeakers` relabels and joins the segments, `SpeakerClusterer.merge` folds the voice centroid into the kept label (letters are never reused), so the person's next segments get the kept label. "You" is never a merge target. Names reset with a new recording or Clear, since labels are re-assigned. Renaming changes the transcript string, so `useTranscriptContext` re-summarizes from scratch.

### Questions mode
A "Questions" toggle (next to Auto, when the source includes system audio) answers as soon as the other side asks something: after each system-audio segment, `isQuestion` (`src/lib/questions.ts`: last sentence ends with "?", or starts with an EN/PT/ES interrogative opening and has ≥3 words; "porque"/"que" are excluded since they open statements) triggers `onTranscription("<speaker>: <question>")` — the same path as Suggest reply. A cooldown (`QUESTION_COOLDOWN_MS`, 8s) avoids firing twice for a question split across segments. When it fires, Auto is told that text was sent (`markSent`), so it isn't sent again.

### Echo filtering (Both mode)
Without headphones the mic hears the call from the speakers, so the same words would appear as the other side *and* as "You". In Both mode `EchoFilter` (`src/lib/echo.ts`) remembers recent texts per channel for 8s (by when the segment closed): a mic text whose words overlap ≥60% with a recent system text (overlap coefficient, accents/punctuation ignored, ≥3 words) is dropped; if the mic text was transcribed first, it is retracted from the transcript when the matching system text arrives (`removeTrailingText`). Different sentences on the two channels are kept.

### Context management (num_ctx + token budget)
Every Ollama chat request (`ollamaChat` / `ollamaChatStream`) sends `options: { num_ctx: settings.contextLength }` (the built-in engine uses it as its context size) — without it Ollama silently truncates to its small default window. `src/lib/context.ts` estimates tokens (~4 chars/token) and `promptBudget()` reserves room for the reply (25% of the window, max 2048). `useGhostAI.sendMessage(content, screenshot?, { context, systemPrompt?, standalone?, kind? })` builds (with the reasoning-aware budget, see "Reasoning"): system prompt (the active preset's, unless overridden) → transcript system message → chat history trimmed newest-first to the remaining budget (`fitHistoryToBudget`, replacing the old fixed `slice(-20)`). `standalone: true` leaves the chat history out (meeting notes).

The **live transcript is never embedded in user messages or stored in history**. `Overlay` passes it as `context` on each request (typed questions, quick actions, Suggest reply, Auto, Summarize, Summary PT). `useTranscriptContext` keeps it bounded: once the unsummarized transcript passes ~40% of the prompt budget, the older part is folded into a running summary in the background via `ollamaChat` (at most half the budget per pass; 30s backoff on failure) and only the recent ~15% stays verbatim. Clearing/restarting the transcript drops the summary. If summarization lags, the verbatim part is still capped (`transcriptTail`).

Auto mode sends only the text added since its last send (`transcriptDelta`); the manual Suggest reply button sends the last ~300 tokens (`transcriptTail`). Both fill `{{transcript}}` in the active preset's `suggestReplyPrompt` with that excerpt (`fillSuggestReplyPrompt`; a template without the placeholder gets the excerpt appended).

### Streaming: request ids, Stop, queue
Every streaming request gets a `requestId` (`useGhostAI.startRequest`). `src/platform/tauri.ts` keeps it per stream: Ollama lines (`http-line`) and built-in chunks (`builtin-chunk`) are tagged with it and only update that reply, and `ollamaChatStream` resolves with the final content once the stream ends — there is no separate "done" event, so a stale or late chunk can never land in another reply. `stopGeneration()` calls `ollamaAbort(id)` (`stream_abort`); the reply keeps its partial text and is marked `stopped`. While a reply streams, `sendMessage` queues new requests (screenshot shortcut, Notes, Summarize, quick actions; at most `MAX_QUEUED_REQUESTS` = 3, oldest dropped) and they run in order afterwards with the settings of that moment. Auto mode is not queued: `Overlay` returns `false` so Auto retries its delta on the next tick. Clear chat aborts the active request and drops the queue.

### Reasoning (thinking models)
`settings.reasoning` (default **on**) leaves `think` out of chat requests, so thinking models (capability `thinking` in `/api/tags`, e.g. qwen3) reason and the reasoning streams separately into `ChatMessage.thinking`, shown live in a collapsible block above the reply. Off sends `think: false`. Never send `think: true`: Ollama rejects it for models without the capability. Background calls (file names, progressive summary) always send `think: false` — reasoning there only delays them and blocks Ollama for the chat.

**Reasoning needs room in the window.** The thinking is generated into the same `num_ctx` as the prompt, and for qwen3.5 Ollama disables KV-cache shifting, so generation simply *stops* at `num_ctx` (`done_reason: "length"`). Measured: a transcript summary took ~3,200 reasoning tokens; with a 5,000-token prompt (history full of earlier summaries) in an 8,192 window the reply came back **empty**. So when `isReasoningActive` (setting on and the model has the `thinking` capability — unknown capabilities count as reasoning) `promptBudget(contextLength, true)` reserves up to half the window (max `REASONING_REPLY_RESERVE` = 4096) instead of a quarter (max 2048); `useTranscriptContext` and the notes request use the same budget. If a reply still ends with `done_reason: "length"` and no content, `useGhostAI` asks again with `think: false` (keeping the reasoning shown) and the reply carries a `notice`; a partial answer cut by the window gets a "Cut off" notice. Summarize / Summary PT are `standalone` (transcript only), so repeated summaries don't pile up in their own prompts.

### Markdown replies
Assistant replies render through `Markdown.tsx` (`react-markdown` + `remark-gfm` + `rehype-highlight`; styles in `globals.css` under `.response-content`). For the zero-network rule nothing in a reply may load or navigate: raw HTML stays disabled (react-markdown default — do not add `rehype-raw`), links render as text with the URL as a tooltip, and images become `[image: alt]`. Code blocks get a copy button. User messages stay plain text.

### Built-in engine (llama.cpp, no Ollama needed)
Ghost AI answers without Ollama: Settings > "Built-in engine (llama.cpp)" (and the onboarding model step) download Gemma 4 GGUFs (`LLAMACPP_CATALOG` in `src/lib/llamacpp.ts`: E2B / E4B / 12B, Q4_K_M, exact byte sizes) from huggingface.co into `<app data>/llm-models` (`models.rs`: resumable via HTTP Range into a `.download` file, size verified before the rename, one download per model; the old Electron app's folder is also searched, so its downloads are reused). Each model's vision projector (`mmproj/<model>.mmproj.Q8_0.gguf`) downloads with it, or later via "Add image support" when `LlamaCppInstalledModel.vision` is false. Downloaded models join the model list under the `llama.cpp/` prefix (`llama.cpp/gemma-4-E4B-it.Q4_K_M`, shown as "Gemma 4 E4B (built-in)" by `modelDisplayName`), so `ollamaChat` / `ollamaChatStream` / `ollamaAbort` route them by name — same chunk/abort/`done_reason` contract, `think: false` honoured, `num_ctx` = the context size. `ollamaStatus` reports `connected` when Ollama *or* a built-in model is available, plus `ollamaConnected` for the Ollama dot; with a built-in model the onboarding Ollama step is optional.

**In process:** llama.cpp is compiled into the app (`llama-cpp-2`, Metal + `mtmd` on macOS); `engine.rs` has one thread own the loaded model, serves requests one at a time, reuses the cached prompt prefix (follow-ups start almost at once), reloads when the file or the window changes and unloads after 10 minutes idle (`IDLE_UNLOAD`). `gemma.rs` formats Gemma 4's prompt (checked against the official template) and splits reasoning from the answer. Images go through `mtmd` with the vision projector. Sampling: temperature 1, top_k 64, top_p 0.95. (The Electron app couldn't do this: Electron's `malloc` is Chromium's PartitionAlloc, which aborts on llama.cpp's multi-GB buffers, so it ran a separate `llama-server`.) Document embeddings still use Ollama (keyword search without it).

### Documents (local retrieval)
The user adds files in the Documents panel (title-bar paperclip). `docs_pick` (`docs.rs`) reads them in Rust — PDF text via `pdf-extract`, .txt/.md as UTF-8; ≤15 MB, scanned PDFs without text are rejected — and `TauriDocumentStore` (`src/platform/tauriDocuments.ts`) splits them with `chunkText` (`src/lib/rag.ts`: ~600-char excerpts; Markdown headings are hard boundaries and each excerpt is prefixed with its section title, so an excerpt — and its embedding — stays on one topic; mixed-topic excerpts made semantic scores indistinguishable in testing) and saves `<app data>/documents/index.json` (`docs_index_save`, written atomically). When the `settings.embeddingModel` (default `nomic-embed-text`) is installed in the local Ollama, chunks are embedded through `/api/embed` (same local-URL/no-cloud checks as chat), with the model's task prefixes (`embeddingPrefix`: `search_document:` / `search_query:` for nomic-embed-text, the query instruction for mxbai-embed-large); otherwise documents are keyword-only and the panel shows the `ollama pull` command, plus "Index existing documents" once a model appears. Embedding-only models are listed separately by `ollamaStatus`, so they never show up as chat models.

On every non-standalone request `useGhostAI` calls `docsSearch` with the message plus the recent transcript tail and the documents' token share. **When all enabled documents fit in that share** (a CV plus a job description, typically) they are sent in full, in document order — a conversational question ("why are you a good fit?") often shares no words with a CV, so ranking would drop exactly what's needed. Otherwise excerpts are ranked (`rankChunks`), hybrid: BM25 over stopword-filtered, accent-free, plural-stripped tokens always; blended 70/30 with cosine similarity when the query and the document were embedded with the same model; near-duplicates of a better-ranked excerpt (word overlap ≥ 85%) are skipped so repeated text can't crowd out the rest. The top excerpts that fit `DOCUMENTS_SHARE` (25%) of the prompt budget go in as a system message (labeled by file name, "don't invent beyond them") before the chat history is fitted, and the reply records `sources`. Meeting notes (standalone) skip documents. A failed search never blocks the reply. Documents can be turned off without being removed.

### Session history (opt-in)
`settings.saveSessions` is **off by default**: nothing is written until the user turns on "Save sessions" (History panel, clock icon in the title bar) or Settings > Privacy > "Save session history". While on, `useSessionHistory` (called by `Overlay`) saves the current session — formatted transcript (speaker names applied), chat messages, model and preset name — through `sessionsSave`, 1s after the last change and never while a reply is streaming. **Titles:** a session starts with a quick title (first question, else the first transcript words, `sessionTitle`); once it holds `AI_TITLE_MIN_CHARS` (120) of text and Ollama is connected, `suggestSessionTitle` (`src/lib/filename.ts`, `think: false`, chat `num_ctx` so the model isn't reloaded) asks for a 3–7-word title in the conversation's language from `titleSource` (the latest meeting notes, else the questions + transcript, head and tail within 3,000 chars), cleaned by `cleanTitle`, and the session is saved again with it. It's renewed each time the session's text doubles (`shouldRetitle`); a failed attempt keeps the quick title and waits for more text. Messages are stored by `toSessionMessages` (`src/lib/sessions.ts`) without screenshots (`hadScreenshot: true` instead) or reasoning. A session gets its UUID on the first save; clearing the chat or the transcript starts a new one, so the saved session keeps what was cleared. Deleting the session that is still open (one, or Delete all) doesn't bring it back: `SessionStore` (`src-tauri/src/sessions.rs`) remembers ids deleted this run and refuses to save them (`{ deleted: true }`), and `useSessionHistory` then starts a new session that leaves out what the deleted one held (its last saved messages and transcript prefix) — only newer content is saved. `SessionStore` (`src-tauri/src/sessions.rs`) runs `sanitize` on save and load — it rebuilds each message from the allowed fields, so a screenshot or reasoning can't reach the disk whatever the UI sends; ids must be UUIDs so they can't name other paths — and keeps the sessions in memory for search; `vault.rs` writes one encrypted file per session to `<app data>/sessions/<uuid>` (atomic, 0600 in a 0700 folder). Search is case- and accent-insensitive, matches all words across title, transcript and messages, and returns a snippet cut from the original text. The History panel opens a session read-only (transcript + messages via `MessageBubble`, notes keep Save .md), exports it as Markdown (`sessions_markdown`), deletes one, or deletes all (second click confirms). Turning saving off doesn't delete anything. **Encrypted:** AES-256-GCM per file, with a 256-bit key created on first use in the macOS Keychain (item "Ghost AI Sessions"; `GHOST_TEST_SESSION_KEY` in tests). Without the key nothing is saved (`sessionsStatus` reports `encrypted: false` and the History panel warns); files that can't be decrypted are skipped, not deleted — Delete all removes them too. macOS asks once for Keychain access (Always Allow), again when the app's signature changes.

**Import from the Electron app:** the History panel shows Import when `ghostAPI.sessionsLegacy` counts some. `legacy.rs` finds `<Electron app data>/sessions/*.json`, decrypts its `safeStorage` data (Chromium OSCrypt v10: PBKDF2-HMAC-SHA1 "saltysalt" ×1003 → AES-128-CBC, IV of spaces) with the password from the Keychain items "ghost-ai Safe Storage" / "Ghost AI Safe Storage" — read only on Import, accounts first and then each password (macOS refuses a search that returns all passwords at once) — and `sessions_legacy_import` (`SessionStore::import`) sanitizes and saves each one, skipping ids that already exist; imported ids go to `electron-imported.json` so a session deleted here isn't offered again.

### macOS 27 look (window, toolbar, type scale)
- **Window**: 560×760 by default at the top-right of the primary work area (`defaultWindowBounds`, shrunk on small screens), min 460×480. Corners and the window border come from macOS (`roundedCorners`); the page draws none. The surface (`.glass`) is the native `under-window` vibrancy with a light/dark tint (`--tint`, `--tint-alpha`) so text stays legible, as macOS 27's more diffused glass.
- **Toolbar** (`.toolbar` in `globals.css`): 52pt unified toolbar, traffic lights centered in it (`TRAFFIC_LIGHT_POSITION`), 88px left inset. Every panel header uses it. In the Overlay: title "Ghost AI" with the model as subtitle, the context meter, then icon buttons (`.tool-btn`, 26pt, 15pt glyphs) grouped in glass capsules (`.tool-group`): view (compact, documents, history) · preset/model · capture · save/clear · settings/help. The 560pt width is what fits all eleven at this size — don't add a toolbar button without making room.
- **Type scale** (Tailwind `fontSize`, rem-based): `text-footnote` 10pt, `text-subhead` 11pt, `text-callout` 12pt, `text-body` 13pt, `text-title3` 15pt at the default `fontSize` 13. `html` font-size is `settings.fontSize`, so the Font size setting scales the whole UI; `mergeSettings` keeps it within 11–17 (`FONT_SIZE_MIN/MAX`). Don't use fixed `text-[Npx]` sizes (they ignore the setting) or anything below `text-footnote`. Labels are sentence case (no uppercase tracking).
- **Shapes**: push buttons, segmented controls, toggles and the chat field are capsules (`rounded-full`); cards/bubbles `rounded-xl`, code blocks `rounded-lg`. Settings sections are grouped inset boxes like System Settings.

### Compact mode
A small card (`CompactView`, 400×180) showing only the latest assistant reply (Markdown, following a streaming reply; the reasoning tail while thinking). `App` switches to the `compact` view from the title-bar button, the `compactMode` shortcut (`toggle-compact` event) or the tray; an effect calls `setCompactMode` (`set_compact_mode`), which saves the window bounds and applies `compactBounds` (top-right corner of the window, clamped to that display's work area) and hides the macOS traffic lights (they'd cover the card's toolbar, and the red one would quit mid-call), restoring both on exit. The window's minimum size is lifted while compact (the card is smaller than it) and restored on exit. The card is click-through: it calls `setIgnoreMouse(true)` (mouse movement still reaches the page) and its toolbar (drag handle + expand) switches the mouse back on while hovered. The Overlay stays mounted underneath, so recording, Auto and Questions keep running.

### First-run setup (onboarding)
`Onboarding.tsx` opens when `settings.onboardingCompleted` is false — new users only: `mergeSettings` sets it to true for settings saved before it existed. Steps come from `setupSteps` (`src/lib/onboarding.ts`): a model (built-in, or Ollama running with a local model), microphone (optional), Screen Recording (optional — needed for system audio and screenshots) and the Whisper model. Finish is enabled once the required ones are done; Skip is always available; Help has "Run setup again". Permissions are polled every 2s (they change in System Settings); the mic uses `request_mic_permission`, Screen Recording has no prompt API so the step opens its privacy pane (`open_privacy_settings`, fixed URLs). The Whisper step only selects the model and shows progress — the hidden Overlay's `AudioCapture` does the loading. Ollama models are never pulled by the app (that would reach ollama.com): the step shows `ollama pull …` to copy.

### Context meter
`useGhostAI` records `contextUsage` for each request (estimated prompt tokens, `promptBudget`, window size, chat messages dropped by `fitHistoryToBudget`). `Overlay` shows it as a thin bar next to the model name (accent < 70%, amber < 90%, red beyond), with the numbers in its tooltip.

### Prompt presets
`src/lib/presets.ts` defines the `Preset` built-ins and pure CRUD helpers (`createPreset`, `duplicatePreset`, `renamePreset`, `updatePreset`, `deletePreset`, `restorePreset`). Built-ins are recognized by id: they can be edited and restored but `deletePreset` is a no-op for them, and `mergePresets` re-adds any that are missing from the stored list (an edited stored copy wins). `getActivePreset(settings)` feeds `useGhostAI` (system prompt) and `Overlay` (Suggest reply/Auto template and the quick-action pills, which replace the old fixed Summarize / Suggest reply / Next steps). The preset editor in `Settings.tsx` edits a local copy, committed only on Save; the title-bar preset dropdown calls `updateSettings({ activePresetId })`.

### Meeting notes
Notes are generated through the normal streaming `sendMessage` so they appear in the chat. `buildMeetingNotesRequest(context, contextLength)` (`src/lib/notes.ts`) puts the format rules in a one-off system prompt (sections Summary / Key decisions / Action items / Open questions; action items as `- [ ] task — owner`, owners taken from the You/A/B/C labels detected in the transcript; written in the conversation's language via `notesLanguage()` — the chosen `transcriptionLanguage`, English for `.en` models, or the transcript's own language on Auto-detect — while the section headings stay in English), and trims the transcript context so instructions + context + request fit `promptBudget`. The reply is tagged `kind: 'notes'`; its **Save .md** button wraps it with `notesDocument()` (title + date/model/preset line) and saves via `saveConversation` with `format: 'md'`, reusing the shared AI file-name helper (`suggestFilename` in `src/lib/filename.ts`).

### Audio capture (Rust) + VAD segmenter
`capture.rs` captures the microphone (`cpal`) and system audio (ScreenCaptureKit, macOS 13+; excludes the app's own audio) and turns each channel into 16 kHz mono. Each channel goes through a VAD segmenter (`segmenter.rs`, a port of `src/lib/segmenter.ts` — keep them in sync): 20 ms frames, RMS vs an adaptive noise floor (starts at 0, falls fast in silence, rises slowly during speech), 200 ms pre-roll, segment closes after ~700 ms of silence or at `transcriptionInterval` (forced cuts happen at the quietest frame of the last second). Closed segments go into a serial queue (`listen.rs`) transcribed one at a time in spoken order, then sent as `listen-event`s. Stop and restarts flush the open segment first. Changing the interval in Settings updates running segmenters.

**Restarts:** a dropped capture restarts by itself without clearing the transcript, Auto or the duration (`schedule_restart` in `main.rs`): on a capture error (ScreenCaptureKit stops streams, e.g. after ~20 minutes) or when the mic delivers nothing for 5 s; at most 3 a minute.

**Microphone permission:** macOS doesn't fail a capture without the Microphone permission — it delivers exact zeros. So `useNativeAudioGraph.start` calls `requestMicPermission` before a Mic/Both recording (the prompt shows the first time; denied stops with an error), and `watch_capture` emits a warning `listen-event` once if the mic has sent only exact zeros for 4 s since the recording started (never after it delivered real sound).

### Whisper model and language selection
`settings.whisperModel` picks one of `WHISPER_MODELS` (`src/lib/whisper.ts`: tiny/base/small, each multilingual or `.en`; ggml downloads of ~78 MB / ~148 MB / ~488 MB from huggingface.co into `<app data>/whisper-models`). `whisper_load` only accepts ids from that list and keeps one model loaded; progress goes out on `whisper-progress`. Transcription runs in Rust (whisper.cpp, compiled by `build.rs` against llama.cpp's ggml — linking whisper.cpp's own ggml next to llama.cpp's fails with duplicate symbols — so both share one Metal backend). `.en` models ignore the language; `'auto'` detects per phrase.

In the UI, `useWhisper(model, language)` reports `needsReload` when the loaded model differs from the selected one. `AudioCapture` reloads right away when idle; while recording it shows a notice and reloads after Stop. A language change applies to the next phrase. Whisper isn't loaded until persisted settings are in (`canLoadWhisper` ← `settingsLoaded`) so the default model isn't downloaded when another one was saved.

### Settings persistence
Settings are stored as `<app data>/settings.json` (`settings_load` / `settings_save`, written atomically; on the first run the old Electron app's file is read if there's none). Rust stores the object as-is; the UI owns the schema. On load, `mergeSettings(DEFAULT_SETTINGS, stored)` (`src/lib/settings.ts`) keeps only known keys whose type matches the default, so fields added later get defaults and obsolete ones (the legacy `language`, the old top-level `systemPrompt`/`suggestReplyPrompt`) are dropped; it also validates the Whisper model/language and the active preset id. `useGhostAI` doesn't save until the load finished (`settingsLoaded`), then saves on every change. Ollama's "auto-select first model" also waits for the load, so it can't be overwritten by it.

### Transcript box is resizable via CSS `resize-y`
The transcript div uses `resize-y` with Tailwind classes (`h-24 min-h-[48px] max-h-[480px]`) instead of a React-controlled `style.height`. This is intentional: setting height via a React style prop would reset the user's drag on every re-render (which happens frequently during transcription). The native resize handle writes inline style directly to the DOM, bypassing React's reconciler.

### Model and preset switching from the title bar
`Overlay.tsx` receives `models` (from `useGhostAI`) and `updateSettings` props. The model-switcher dropdown calls `updateSettings({ selectedModel })` directly — no navigation to Settings required. The preset switcher next to it uses the same dropdown pattern (and `useClickOutside`) with `updateSettings({ activePresetId })`.

### Auto mode (`useAutoSend`)
The timer is an effect on `[enabled, recording, interval]`, so it stops during a stream auto-restart and resumes after, and a new interval (10-120s) restarts it without reloading Whisper. The transcript getter and the send callback are read through refs, so the timer never sees stale values. Each tick sends only `transcriptDelta` since the last accepted send; a declined send (reply still streaming) is retried on the next tick.

### Tray and crop window
`desktop.rs` builds the menu-bar tray (no Dock icon in the packaged app); its labels show the configured shortcuts and its Screenshot items run the same action as the shortcuts. The crop flow (`screenshot_crop`) captures the display under the pointer, opens the same app page in a second window labeled `crop` (`src/platform/CropOverlay.tsx`, background preview from `crop_preview` as JPEG to keep Retina captures small), hides the main window during selection, cuts the crop from the native-resolution image (`crop_finish`) and restores the window on finish. Screenshots use ScreenCaptureKit and need macOS 14+.

### Screen-sharing protection
`settings.hideFromScreenShare` (default **on**) sets the window's content protection (`window_action` `contentProtection`) — also set when the window is created, so the overlay never flashes into a share. It hides the window from screen sharing, recordings and screenshots taken by other apps — and from Ghost AI's own screenshots (a plus: the overlay doesn't cover what's being analyzed). It also blanks the window for tools that capture it (e.g. UI automation screenshots); turn it off in Settings > Privacy when that's needed.

### Configurable global shortcuts
`settings.shortcuts` holds accelerators (Electron/Tauri syntax, e.g. `CommandOrControl+Shift+G`) (`src/lib/shortcuts.ts`: defaults, `isValidAccelerator` — at least one non-Shift modifier unless it's an F-key, `acceleratorFromKeyEvent` — uses `KeyboardEvent.code`, so Option doesn't turn G into ©, `formatAccelerator` for labels). The app registers the defaults at startup (`tauri-plugin-global-shortcut`, `desktop.rs`); once settings load, `useGhostAI` sends the stored ones via `shortcutsUpdate`, which re-registers everything and returns the actions that failed (when another app owns the combination) — Settings shows "In use by another app". Duplicates block Save. While a recorder is active, `shortcutsSuspend` unregisters them so pressing the old combination doesn't fire it. Labels in the Overlay, Help, ChatInput placeholder and tray all follow the setting.

### Content-Security-Policy
`src-tauri/tauri.conf.json` sets the CSP (`csp` / `devCsp`). Production: `default-src 'none'`, `script-src 'self'`, images `self data: blob:` (screenshots), and `connect-src` only Tauri's IPC (`ipc:`, `http://ipc.localhost`) — the UI never touches the network; Ollama and downloads go through Rust (`http.rs` reaches only localhost; downloads only huggingface.co). Dev adds what Vite needs on 127.0.0.1:5174. If the UI ever needs a new source, add it there deliberately.

### Network policy (zero data leaving the machine)
The app reaches the internet for one thing only: **model downloads the user asked for** (built-in Gemma, Whisper, speaker model), from huggingface.co. Enforced in Rust, not only in the UI:
- `models.rs` `download_file`: HTTPS only, and every redirect must stay on `huggingface.co` / `*.huggingface.co` / `*.hf.co` (`is_download_host`); no Referer.
- `whisper_load` / `speaker_load` never download unless called with `allowDownload: true`, which only a Download/Retry click passes. Nothing downloads at startup or on a settings change.
- `http.rs`: local Ollama only, endpoint allowlist, cloud models refused (by name suffix and by `remote_host` in `/api/tags`), DNS pinned to loopback.
- A navigation guard plugin (`main.rs` `navigation_guard`, `http::is_app_page`) keeps the windows on the app's own pages.
- `src/__tests__/networkPolicy.test.ts` fails if the CSP gains a network source, the capabilities grow, or UI code calls `fetch`/`XMLHttpRequest`/`WebSocket`/`window.open`.

## Adding New Features

### Adding a new audio action button (e.g., "Summary PT" / "Notes" pattern)

1. **Add prop to `AudioCaptureProps`** in `src/components/AudioCapture.tsx`:
   ```typescript
   interface AudioCaptureProps {
     onNewAction: (text: string) => void
     // ... existing props
   }
   ```
2. **Destructure the prop** in the component function signature
3. **Create a handler**:
   ```typescript
   const handleNewAction = useCallback(() => {
     if (!transcript.trim()) return
     onNewAction(transcript.trim())
   }, [transcript, onNewAction])
   ```
4. **Add the button** in the button row (after Summarize/Summary PT/Notes, before Save). Capture/transcription logic belongs in the audio hooks (`src/hooks/useAudioGraph.ts` etc.) or `src/lib/`, not in the component
5. **Wire it in `Overlay.tsx`** by passing the callback with the appropriate prompt to `sendMessage()`
6. **Document in `HelpPanel.tsx`** under "Audio Buttons" section

### Adding a new backend call (Tauri command)

1. **Rust** (`src-tauri/src/main.rs`, or `desktop.rs` for window/desktop work): add a `#[tauri::command]` function and list it in `generate_handler!`. Events to the UI go out with `app.emit("event-name", payload)`
2. **Adapter** (`src/platform/tauri.ts`): implement the `GhostAPI` method with `invoke('command_name', { ... })` (or `listen` for events)
3. **Types** (`src/types.ts`): add the method signature to the `GhostAPI` interface
4. **Use in the UI**: call via `window.ghostAPI.newMethod()`
5. **Tests**: add a matching `vi.fn()` to `src/__tests__/setup.ts`; adapter behaviour goes in `tauriPlatform.test.tsx` (it mocks `@tauri-apps/api`); Rust logic gets unit tests in its module
6. Anything that reaches the network must stay within the Security Constraints (localhost, or huggingface.co for model downloads)

### Adding a new view/panel

1. Add the view name to the `View` type union in `src/App.tsx`: `type View = 'overlay' | 'settings' | 'help' | 'compact' | 'onboarding' | 'newview'` (keep the Overlay mounted — it hosts AudioCapture)
2. Create the component in `src/components/NewView.tsx` with an `onBack` prop
3. Add the conditional render in `App.tsx`
4. Add a button in `Overlay.tsx` title bar to navigate to it

### Adding a new setting

1. Add the field to `Settings` interface in `src/types.ts`
2. Add the default value in `DEFAULT_SETTINGS` in `src/hooks/useGhostAI.ts` — `mergeSettings` then fills it in for users whose stored settings predate it (add a validity check there if not every value of that type is acceptable)
3. Add the UI control in `src/components/Settings.tsx`
4. Use the value where needed (components read `settings.newField`). It is persisted automatically
5. Tests build settings with `makeSettings()` from `src/__tests__/fixtures.ts`, so fixtures pick up the default

## Gotchas and Pitfalls

- **`gemma3:4b` does NOT support audio input** - Audio must always be transcribed to text first via Whisper, then sent as text to Ollama.
- **Whisper downloads the selected model only when the user clicks Download** (onboarding or the audio bar; ~148 MB for the default base; ~78 MB tiny, ~488 MB small, ggml) from Hugging Face, cached under `<app data>/whisper-models` after that. Until then `useWhisper` reports `missing`; `loadModel()` never downloads, `downloadModel()` does.
- **Speaker model (`wavlm-base-plus-sv`) downloads only when the user clicks Download** after turning on "Speakers" (~400 MB) from Hugging Face, cached under `<app data>/whisper-models` (the old Electron app's copy is reused). It runs in the app process; audio/embeddings never leave the machine. Tuning lives in the **Speaker Separation** Settings slider (`settings.speakerThreshold`): too low merges different speakers into one, too high splits one person into many.
- **System audio on macOS requires Screen Recording permission** (not just microphone): it's captured with ScreenCaptureKit. With `npm run dev` the permissions belong to the terminal app (quit and reopen it after granting them).
- **Screenshots need macOS 14+** (ScreenCaptureKit's screenshot API); on 13 they fail with an error and the rest works.
- **macOS builds with only the Command Line Tools**: `build.rs` adds their Swift libraries and `libclang_rt.osx.a` to the link, and `.cargo/config.toml` sets the deployment target to 13.0 — don't remove them. `tauri.conf.json` sets `macOSPrivateApi`, and `Cargo.toml` must declare the matching `macos-private-api` feature, or the Tauri CLI rewrites `Cargo.toml` on every run.
- **macOS 13+ required** for system audio capture (ScreenCaptureKit).
- **Silence detection**: RMS 0.002 is the absolute floor for speech in the VAD segmenter (above an adaptive noise floor) and a final silence check before Whisper.
- **Hallucination filtering** — Whisper may hallucinate on silent/noisy input. Common hallucinations like repeated phrases or phantom text are filtered out (`src/lib/audio.ts`, applied in `AudioCapture.tsx`).
- **Window is always-on-top, floating level 1, visible on all workspaces** including fullscreen. This is intentional for overlay behavior.
- **Do NOT add any analytics, telemetry, or external API calls.** The entire project philosophy is zero data leaving the machine.
- **All user-facing text must be in English** (UI labels, button text, help descriptions, prompts). The system prompt and error messages are all English.
- **Transcription language** comes from `settings.transcriptionLanguage` (default `'english'`). `'auto'` detects per VAD segment, which can flip languages on short phrases; `.en` models ignore the setting. The old `language: 'pt-BR'` field is gone (dropped by `mergeSettings`).
- **Built-in presets can't be deleted** — only edited and restored. Keep their ids (`general`, `technical-interview`, `sales-call`, `lecture`) stable: stored edits are matched by id.

## Global Shortcuts

Defaults (all configurable in Settings > Shortcuts; see "Configurable global shortcuts"):

| Shortcut | Action |
|----------|--------|
| `Cmd+Shift+G` | Toggle overlay visibility (show/hide) |
| `Cmd+Shift+S` | Capture the screen under the pointer and send it to the model for analysis |
| `Cmd+Shift+X` | Open a crop overlay on the screen under the pointer, capture the selected region, send to the model |
| `Cmd+Shift+A` | Focus the chat text input (shows overlay if hidden) |
| `Cmd+Shift+M` | Toggle compact mode |

## Testing

The project has a Vitest test suite (`npm test`). Currently **565 tests** across 45 test files under `src/__tests__/`.

### Running tests

```bash
npm test             # Run once
npm run test:watch   # Watch mode
cd src-tauri && cargo test --release --lib   # Rust unit tests
```

Some Rust tests use real models when env vars point at them (e.g. `GHOST_SPEAKER_MODEL` / `GHOST_SPEAKER_WAVS` in `speaker.rs`) and skip otherwise. The app also runs on Linux under Xvfb (WebKitGTK, CPU only, no system audio or screenshots) for end-to-end checks; `src-tauri/src/bin/listen.rs` and `bench.rs` test capture/Whisper/speakers and Gemma without a window.

### Test conventions

- **Framework**: Vitest + React Testing Library + `@testing-library/jest-dom`
- **`window.ghostAPI` mock**: defined in `src/__tests__/setup.ts` (all `GhostAPI` methods are vi.fn()), re-created before each test via `beforeEach`. When adding new methods to `GhostAPI`, add a matching `vi.fn()` mock to `setup.ts`.
- **Tauri APIs**: components and hooks are tested through `window.ghostAPI` mocks; the adapter (`src/platform/*.ts`) is tested with `@tauri-apps/api` mocked (`tauriPlatform.test.tsx`, `tauriStores.test.ts`).
- **Whisper and Ollama** are external services — mock their responses via `ghostAPI` mocks.
- **Audio APIs** (`AudioContext`, `MediaStream`, `mediaDevices`) are stubbed in `setup.ts`.
- **New components**: add a `src/__tests__/ComponentName.test.tsx` — see `MessageBubble.test.tsx` as a reference.
- **Settings fixtures**: use `makeSettings(overrides)` from `src/__tests__/fixtures.ts` (real defaults; `systemPrompt` / `suggestReplyPrompt` overrides go to the General preset).
- **Pure logic** in `src/lib/` gets its own `*.test.ts` (see `segmenter.test.ts`, `presets.test.ts`, `whisper.test.ts`, `notes.test.ts`, `mergeSettings.test.ts`).

## Security Constraints

- No secrets, API keys, tokens, or private data in the codebase
- No external network calls except to `localhost` (Ollama) and `huggingface.co` (model downloads: Whisper / speaker model on first use, built-in Gemma 4 models and their image support when the user clicks Download). llama.cpp and whisper.cpp run in process and open no sockets
- The UI runs under a CSP whose `connect-src` allows only Tauri's IPC (see "Content-Security-Policy"); `http.rs` only reaches localhost (no redirects, no proxy)
- The overlay is hidden from screen sharing by default (window content protection)
- Settings (incl. prompts) are stored only locally in `<app data>/settings.json`; `whisper_load` only accepts model ids from `WHISPER_MODELS`
- Documents and their index stay in `<app data>/documents/`; embeddings come only from the local Ollama
- Session history is opt-in (`saveSessions` default false), stays in `<app data>/sessions/` encrypted (AES-256-GCM, key in the Keychain), and never stores screenshots; the Electron sessions' Keychain password is read only when the user clicks Import
- **Ollama must be local**: `isLocalOllamaUrl` (`src/lib/ollama.ts`) accepts only `localhost`/`*.localhost`, `127.0.0.0/8` and `::1` over http(s). The adapter checks it on every Ollama request (`src/platform/tauri.ts`) and `http.rs` only connects to loopback hosts, Settings won't save another URL, and `mergeSettings` resets a stored one. **Cloud models** (`remote_host` in `/api/tags`, or a `-cloud`/`:cloud` name) are proxied by the local Ollama to ollama.com, so they are hidden from the model list and refused by the adapter
- Tauri capabilities (`src-tauri/capabilities/`) grant the UI only the core APIs and the app's own commands; file access goes through those commands (dialogs, app-data files), never a general filesystem API
- `package.json` has `"private": true` to prevent accidental npm publish
