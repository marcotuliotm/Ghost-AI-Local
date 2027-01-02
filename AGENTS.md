# AGENTS.md - Ghost AI Project Guide

## Project Overview

Ghost AI is a **100% local, anonymous AI assistant** built as a macOS overlay app (Tauri 2: React UI in the system WebView, Rust backend). It provides real-time suggestions during conversations, meetings, and interviews. Zero cloud, zero telemetry — Gemma 4 (llama.cpp), Whisper (whisper.cpp) and the speaker model run inside the app process. There is no Ollama and no local server.

The app replaced an Electron version (removed). The only thing kept from it is **History > Import** (`src-tauri/src/legacy.rs`), which reads the sessions it saved.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Tauri 2.13 (`src-tauri/`, Rust); system WebView (WKWebView on macOS) |
| Frontend | React 18 + TypeScript 5 |
| Bundler | Vite 6 (`vite.config.mts`, output `dist/`, bundled by Tauri) |
| Styling | TailwindCSS 3 |
| LLM | llama.cpp via the `llama-cpp-2` crate (=0.1.161, `metal` + `mtmd` on macOS) running Gemma 4 GGUFs, in process (default model `llama.cpp/gemma-4-E4B-it.Q4_K_M`) |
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
│   │   ├── tauri.ts          # GhostAPI over Tauri commands/events (everything runs in Rust)
│   │   ├── localCopy.ts      # Cmd+C / Cmd+X of selected text through copy_text (stays on this Mac)
│   │   ├── systemLookup.ts   # Blocks the WebView's context menu and Force Touch lookup (they can send text to Google/Apple)
│   │   └── CropOverlay.tsx   # Crop selection page (window labeled "crop")
│   ├── components/
│   │   ├── Overlay.tsx       # Main UI: chat, quick actions, audio, save, welcome screen
│   │   ├── AudioCapture.tsx  # Audio UI: source/Speakers/Questions/Auto controls, transcript (renamable speakers), action buttons; wires the audio hooks
│   │   ├── ChatInput.tsx     # Text input with send / Stop (Esc) and queued count
│   │   ├── DocumentsPanel.tsx # Documents for retrieval: add / on-off / remove
│   │   ├── HistoryPanel.tsx  # Saved sessions: Save sessions toggle, search, open, Export .md, delete, Import (Electron sessions)
│   │   ├── CompactView.tsx   # Compact mode card: latest suggestion, click-through, drag/expand toolbar
│   │   ├── Markdown.tsx      # Reply rendering: shows the HTML markdown.rs builds, code-block copy buttons
│   │   ├── MessageBubble.tsx # Chat message: Markdown reply, collapsible reasoning, copy, Save .md on meeting notes
│   │   ├── BuiltInModels.tsx # Built-in engine: Gemma 4 catalog, download progress/cancel, Use, Delete, Add image support
│   │   ├── Onboarding.tsx    # First-run setup: Gemma 4 download, mic / Screen Recording, Whisper download
│   │   ├── ShortcutRecorder.tsx # Click-and-press recorder for a global shortcut
│   │   ├── Settings.tsx      # Settings panel (model, context window, preset editor, appearance, Whisper model/language, transcription); edits stay local until Save, Back asks twice when there are any
│   │   └── HelpPanel.tsx     # Help reference (shortcuts, buttons, descriptions)
│   ├── hooks/
│   │   ├── useGhostAI.ts     # Core hook: chat streaming, settings, connection check, token-budgeted history
│   │   ├── useTranscriptContext.ts # Progressive transcript summary → per-request context
│   │   ├── useNativeAudioGraph.ts # Capture driven by ghostAPI.nativeAudio: phrases arrive transcribed and labeled (speaker, question, echo retraction)
│   │   ├── useDiarization.ts # Speakers mode: the switch, the speaker model's download/load, threshold and merges sent to Rust
│   │   ├── useAutoSend.ts    # Auto timer: sends only the new text, retries when declined
│   │   ├── useSessionHistory.ts # Saves the current session (debounced, after streaming) while saveSessions is on
│   │   ├── useConfirmClick.ts # Two-click confirmation for destructive buttons (History Delete / Delete all, Documents remove, model Delete, Clear chat / transcript, recording over a transcript, leaving Settings with unsaved edits)
│   │   ├── useStickToBottom.ts # Chat scroll: follows the newest text until the user scrolls up (Jump to latest)
│   │   ├── useLlamaCpp.ts    # Built-in models: installed list, downloads, actions, image support
│   │   └── useWhisper.ts     # Whisper model load/status/progress, model/language, reload detection
│   ├── lib/                  # Pure logic (each with *.test.ts)
│   │   ├── compact.ts        # Compact window bounds (top-right anchored, kept in the work area)
│   │   ├── window.ts         # Main window size/min size, toolbar height, traffic-light position, default bounds
│   │   ├── context.ts        # Token estimates, history budget, transcript delta/tail, compaction planning
│   │   ├── filename.ts       # AI-generated file names (shared by every Save), session titles + date stamps
│   │   ├── notes.ts          # Meeting notes: prompt, budget fitting, Markdown export
│   │   ├── coach.ts          # Speech coach: grammar-review prompt for the user's own phrases, filler-word counts
│   │   ├── onboarding.ts     # Setup steps (required vs optional) from model/permission/Whisper state
│   │   ├── presets.ts        # Built-in prompt presets, CRUD, merge/validation, {{transcript}} filling
│   │   ├── llamacpp.ts       # Built-in engine: Gemma 4 catalog, `llama.cpp/` model names, default model, reasoning capability
│   │   ├── rag.ts            # Document excerpts in the prompt: budget fitting, system message (search is in documents.rs)
│   │   ├── screenshot.ts     # Native (Retina) capture size, downscale for full screenshots
│   │   ├── sessions.ts       # Session history: types, quick/AI titles (sanitizing, search and export are in sessions.rs)
│   │   ├── settings.ts       # mergeSettings(): stored settings over DEFAULT_SETTINGS
│   │   ├── shortcuts.ts      # Default/validated global shortcuts, key-event recording, labels
│   │   ├── transcript.ts     # TranscriptSegment, merging, formatting with speaker names, echo retraction
│   │   └── whisper.ts        # Whisper models (ids, ggml sizes) and languages
│   └── styles/globals.css    # TailwindCSS + custom glass/animation styles
├── src-tauri/                # Rust backend — see src-tauri/README.md for the module table
│   ├── src/main.rs           # App setup, state, commands (settings, built-in models/chat, Whisper, speaker, audio, sessions, documents, files)
│   ├── src/desktop.rs        # Window (visibility, opacity, compact, level), shortcuts, tray, screenshots + crop, permissions
│   ├── src/macos.rs          # NSWindow calls, pointer, permissions, ScreenCaptureKit screenshot
│   ├── src/engine.rs, gemma.rs, models.rs   # In-process Gemma 4, prompt format/reasoning parser, catalog + downloads
│   ├── src/capture.rs, segmenter.rs, listen.rs, whisper.rs, speaker.rs, diarize.rs # Audio → phrases → text → speaker / echo / question
│   ├── src/vault.rs, settings.rs, legacy.rs, docs.rs, pdf.rs, documents.rs, markdown.rs, navigation.rs, screen.rs, geometry.rs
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
cd src-tauri && cargo test --release --test pdf_worker   # PDF worker (needs dist/: npm run build first)
```

macOS needs Node 22, Rust, the Xcode Command Line Tools and `cmake`; the first Rust build compiles llama.cpp and whisper.cpp (a few minutes). If `tauri dev` fails with "failed to run 'cargo metadata'", Rust isn't on the PATH: `source "$HOME/.cargo/env"`. On Linux the app builds and runs (WebKitGTK, CPU only) without system-audio capture or screenshots — useful for tests under Xvfb.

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
│                              │                      │  - Documents (chunks, BM25 search) │
│                              │                      │  - Window, tray, shortcuts,        │
│                              │                      │    screenshots, permissions        │
│                              │                      │  - Files: settings, sessions       │
│                              │                      │    (encrypted), documents, saves   │
└──────────────────────────────┘                      └────────────────────────────────────┘
```

Rust owns capture, transcription, speakers/echo/questions (`diarize.rs`), models, documents, sessions and Markdown rendering. The TS left in `src/lib` is UI-side logic only: context budgeting (`context.ts`), presets, notes prompts, transcript formatting, filenames, shortcuts and settings defaults.

Components and hooks only use the `GhostAPI` interface (`src/types.ts`); `src/platform/tauri.ts` implements it. Tests mock it in `src/__tests__/setup.ts`.

### Data Flow

1. **Chat**: User input -> `useGhostAI.sendMessage()` (queued if a reply is streaming) -> `ghostAPI.chatStream({ requestId, ... })` -> `builtin_chat` (Rust engine; the model is named `llama.cpp/<file>`, any other name is refused). Chunks `{ requestId, content, thinking }` arrive on `builtin-chunk`; the call resolves with the final `{ content, thinking, aborted?, doneReason }`. `stream_abort` stops it
2. **Audio**: `audio_start` (source, Whisper model, language, interval) -> Rust captures each channel (ScreenCaptureKit / cpal) -> 16 kHz mono -> VAD segmenter (`segmenter.rs`) -> serial Whisper queue -> with Speakers on, system phrases also get a wavlm embedding -> `diarize::Labeler` (speaker A/B/C, mic echo dropped or retracted, question flag) -> `listen-event` `{ type: 'segment', channel, text, speaker?, question?, retract? }` -> `useNativeAudioGraph` -> AudioCapture's `handleSegment` (retraction, append, Questions, Auto) -> transcript
3. **Screenshot**: Global shortcut, tray or button -> `screenshot_capture` / `screenshot_crop` (display under the pointer, ScreenCaptureKit, macOS 14+, Ghost AI's windows excluded) -> full screenshot downscaled to 1920px long edge / crop cut from the native image -> data URL -> sent with an analysis prompt (built-in Gemma needs its vision projector)
4. **Settings**: on startup `useGhostAI` calls `settingsLoad` -> `mergeSettings(DEFAULT_SETTINGS, stored)`; every later change is written back with `settingsSave`
5. **Meeting notes**: Notes button (or the offer after Stop) -> `Overlay` builds the request from `useTranscriptContext().getContext()` via `buildMeetingNotesRequest` -> `sendMessage(..., { systemPrompt, standalone: true, kind: 'notes' })` streams the Markdown into the chat -> **Save .md** on that reply -> `saveConversation` with `format: 'md'` (`save_text_file`, native dialog)

### Tauri commands and events

Commands (`invoke`, registered in `src-tauri/src/main.rs`):

| Command | Purpose |
|---------|---------|
| `settings_load` / `settings_save` | Raw stored settings object (the UI merges/validates) |
| `builtin_list` / `builtin_download` / `builtin_cancel` / `builtin_delete` | Built-in Gemma models: installed (with `vision`), resumable downloads from huggingface.co (`llamacpp-progress`), image-support (mmproj) downloads |
| `builtin_chat` / `stream_abort` | In-process Gemma 4 chat (messages + `images`); chunks on `builtin-chunk`; abort by request id |
| `whisper_load` / `whisper_status` | Load a Whisper model from `WHISPER_MODELS`. Downloads (with `whisper-progress`) only with `allowDownload: true` (the user's Download click); otherwise a missing model answers `missing` |
| `speaker_load` / `speaker_status` | Speaker model (reuses the Electron download). Downloads (with `embed-progress`) only with `allowDownload: true`; otherwise `missing` |
| `audio_start` / `audio_stop` | Capture + transcription + labels; phrases and status on `listen-event` |
| `speakers_set` / `speakers_merge` / `transcript_reset` | Speakers mode on/off and threshold; fold one speaker's voice into another; forget speakers and echo memory (Clear) |
| `markdown_render` | A reply as safe HTML (`markdown.rs`) |
| `save_text_file` | Native save dialog + write (.txt / .md) |
| `copy_text` | Native clipboard; on macOS for this Mac only (no Universal Clipboard) |
| `sessions_status` / `sessions_save` / `sessions_search` / `sessions_get` / `sessions_markdown` / `sessions_delete` / `sessions_delete_all` | Session history (`sessions.rs`: sanitizing, deleted-this-run ids, search, Markdown export) over the encrypted files (`vault.rs`) |
| `sessions_legacy_scan` / `sessions_legacy_import` | Electron session import (count; decrypt with the Keychain password, save sanitized, remember imported ids) |
| `docs_add` / `docs_list` / `docs_remove` / `docs_set_enabled` / `docs_search` | Documents (`documents.rs`): file picker + text extraction (PDF via `pdf-extract`, `docs.rs`), chunking, the index file, keyword search |
| `window_action` | hide / quit / move / resize / ignore mouse / content protection |
| `app_info` | Memory, uptime and GPU backend (diagnostics) |
| `set_opacity` / `set_compact_mode` | Window opacity; compact card on/off (saves and restores bounds) |
| `shortcuts_update` / `shortcuts_suspend` | Register `settings.shortcuts` (returns `failed`); pause while recording one |
| `screenshot_capture` / `screenshot_crop` / `crop_preview` / `crop_finish` | Full screenshot; crop window flow |
| `permission_status` / `request_mic_permission` / `open_privacy_settings` | Onboarding permissions (fixed privacy-pane URLs) |

Events to the UI: `builtin-chunk`, `listen-event`, `llamacpp-progress`, `whisper-progress`, `embed-progress`, `screenshot-captured`, `focus-input`, `toggle-compact`, `open-settings`, `overlay-visibility`.

### Key Interfaces (src/types.ts)

```typescript
interface Settings {
  selectedModel: string        // default: 'llama.cpp/gemma-4-E4B-it.Q4_K_M' (a non-built-in name is reset by mergeSettings)
  opacity: number              // window opacity 0-1 (default 0.9)
  fontSize: number             // body text size in px, scales the whole UI (default 13, kept within 11-17)
  transcriptionInterval: number // max speech-segment length in seconds 3-30 (default 10), live
  speakerThreshold: number     // cosine-similarity threshold for speaker separation 0.5-0.95 (default 0.85)
  contextLength: number        // context window (num_ctx) of every chat request (default 8192)
  whisperModel: string         // Hugging Face id from WHISPER_MODELS (default 'onnx-community/whisper-base')
  transcriptionLanguage: string // 'auto' | 'english' | 'portuguese' | ... (default 'english'); replaced the legacy `language`
  presets: Preset[]            // built-ins first (General, Technical interview, Sales call, Lecture/Class), then user presets
  activePresetId: string       // default 'general'
  reasoning: boolean           // default true: thinking models reason (shown above the reply); false sends think: false
  shortcuts: Shortcuts         // { toggleOverlay, screenshot, cropScreenshot, focusInput, compactMode } as accelerators
  hideFromScreenShare: boolean // default true: setContentProtection on the overlay
  onboardingCompleted: boolean // first-run setup done/skipped; true for anyone with older saved settings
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
`AudioCapture.tsx` is the UI; the audio work is in Rust. `useNativeAudioGraph` (driven by `ghostAPI.nativeAudio`: `audio_start` / `audio_stop`, `listen-event`s, level, duration; restarts happen in Rust) hands each phrase to `handleSegment`, which arrives transcribed (whisper.cpp, silence and hallucinations already filtered) and labeled by `diarize.rs`: `speaker` (Speakers mode), `question` (system phrases) and `retract` (mic echo to take back). The component removes a retracted mic text, appends the phrase and fires Questions mode; `useAutoSend` owns the Auto timer. It keeps the transcript in state and mirrors it in refs (`updateSegments`) so Auto reads the latest text without waiting for a re-render. Pure transcript helpers live in `src/lib/transcript.ts`. A capture error shows in full on its own line (`role="alert"`); when it names a permission (`permissionForError`, matching the messages in `capture.rs` / `main.rs`) it gets an **Open System Settings** button, and the source selector stays available so another source can be used. The control row and the transcript buttons wrap (`flex-wrap`), so nothing is cut off at the minimum width (460px) with the largest font (17px).

### Speaker diarization (hybrid: channel + voice clustering)
"Speakers" mode labels who is talking. It combines two signals:
1. **Channel separation** — mic and system audio go through separate segmenters, so each segment has one channel. Mic = "You"; system = the other side.
2. **Voice clustering (A/B/C)** — each system-audio phrase is embedded in Rust by a local speaker model (`Xenova/wavlm-base-plus-sv` `onnx/model.onnx`, ~400 MB, run by tract in `speaker.rs` on a fixed 4 s window: short phrases repeated, long ones centered — tract can't plan this graph with a symbolic length) and the L2-normalized embedding is clustered online in Rust by `SpeakerClusterer` (`src-tauri/src/diarize.rs`, cosine similarity = dot product, threshold = `settings.speakerThreshold`, sent by `useDiarization` through `speakers_set` whenever it changes); new speakers get the next letter (A, B, C…). The phrase reaches the UI with its label; the embedding never does.

The transcript is stored as `TranscriptSegment[] = { speaker, text }` (consecutive same-speaker segments merge). If the embedding model isn't ready or fails, system speech falls back to the label "Other" (channel-only) — it never crashes. Clustering granularity is one label per segment, so speakers that overlap within a segment share a label; the **Speaker Separation** setting (default 0.85) is the accuracy knob — higher separates more speakers, lower merges similar voices.

**Renaming speakers:** clicking an A/B/C/Other chip opens an inline name field (Enter saves, Esc cancels, empty restores the label; "You" can't be renamed). Names (`speakerNames`) are applied when formatting (`formatSegments(segments, names)`), so the formatted string (`You: … / Maria: …`) that goes to the model, notes and saved files uses them retroactively. `onTranscriptChange(text, speakers)` also hands the parent the displayed speaker list, which `Overlay` passes to `buildMeetingNotesRequest` for action-item owners. Prompts describe labels generically ("You" is the user; any other label — a name, or A/B/C/Other — is another participant). Only the clicked chip turns into the input (one per label would steal focus from each other and close the rename at once). **Merging:** renaming a label to a name another label already shows (case-insensitive) or to that label's letter ("B") merges them — one person the clustering split in two: `mergeSpeakers` relabels and joins the segments, `speakers_merge` (`SpeakerClusterer::merge`) folds the voice centroid into the kept label (letters are never reused), so the person's next segments get the kept label. "You" is never a merge target. Names reset with a new recording or Clear, since labels are re-assigned. Renaming changes the transcript string, so `useTranscriptContext` re-summarizes from scratch.

### Questions mode
A "Questions" toggle (next to Auto, when the source includes system audio) answers as soon as the other side asks something: system phrases that `is_question` (`diarize.rs`: last sentence ends with "?", or starts with an EN/PT/ES interrogative opening and has ≥3 words; "porque"/"que" are excluded since they open statements) marks with `question: true` trigger `onTranscription("<speaker>: <question>")` — the same path as Suggest reply. A cooldown in the UI (`QUESTION_COOLDOWN_MS`, 8s) avoids firing twice for a question split across segments. When it fires, Auto is told that text was sent (`markSent`), so it isn't sent again.

### Echo filtering (Both mode)
Without headphones the mic hears the call from the speakers, so the same words would appear as the other side *and* as "You". In Both mode `EchoFilter` (`src-tauri/src/diarize.rs`) remembers recent texts per channel for 8s (by when the segment closed): a mic text whose words overlap ≥60% with a recent system text (overlap coefficient, accents/punctuation ignored, ≥3 words) is dropped before it reaches the UI; if the mic text was transcribed first, the matching system phrase arrives with `retract` and the UI removes it (`removeTrailingText`). Different sentences on the two channels are kept.

### Context management (num_ctx + token budget)
Every chat request (`chat` / `chatStream`) sends `options: { num_ctx: settings.contextLength }`, the engine's context size. `src/lib/context.ts` estimates tokens (~4 chars/token) and `promptBudget()` reserves room for the reply (25% of the window, max 2048). `useGhostAI.sendMessage(content, screenshot?, { context, systemPrompt?, standalone?, kind? })` builds (with the reasoning-aware budget, see "Reasoning"): system prompt (the active preset's, unless overridden) → transcript system message → chat history trimmed newest-first to the remaining budget (`fitHistoryToBudget`, replacing the old fixed `slice(-20)`). `standalone: true` leaves the chat history out (meeting notes).

The **live transcript is never embedded in user messages or stored in history**. `Overlay` passes it as `context` on each request (typed questions, quick actions, Suggest reply, Auto, Summarize, Summary PT). `useTranscriptContext` keeps it bounded: once the unsummarized transcript passes ~40% of the prompt budget, the older part is folded into a running summary in the background via `chat` (at most half the budget per pass; 30s backoff on failure) and only the recent ~15% stays verbatim. Clearing/restarting the transcript drops the summary. If summarization lags, the verbatim part is still capped (`transcriptTail`).

Auto mode sends only the text added since its last send (`transcriptDelta`); the manual Suggest reply button sends the last ~300 tokens (`transcriptTail`). Both fill `{{transcript}}` in the active preset's `suggestReplyPrompt` with that excerpt (`fillSuggestReplyPrompt`; a template without the placeholder gets the excerpt appended).

### Streaming: request ids, Stop, queue
Every streaming request gets a `requestId` (`useGhostAI.startRequest`). Chunks (`builtin-chunk`) are tagged with it and only update that reply, and `chatStream` resolves with the final content once the stream ends — there is no separate "done" event, so a stale or late chunk can never land in another reply. `stopGeneration()` calls `chatAbort(id)` (`stream_abort`); the reply keeps its partial text and is marked `stopped`. While a reply streams, `sendMessage` queues new requests (screenshot shortcut, Notes, Summarize, quick actions; at most `MAX_QUEUED_REQUESTS` = 3, oldest dropped) and they run in order afterwards with the settings of that moment. Auto mode is not queued: `Overlay` returns `false` so Auto retries its delta on the next tick. Clear chat aborts the active request and drops the queue.

### Reasoning (thinking models)
`settings.reasoning` (default **on**) leaves `think` out of chat requests, so Gemma 4 (capability `thinking`, `toModelListEntry`) reasons and the reasoning streams separately into `ChatMessage.thinking`, shown live in a collapsible block above the reply. Off sends `think: false`. Background calls (file names, progressive summary) always send `think: false` — reasoning there only delays them and holds the engine (one request at a time) away from the chat.

**Reasoning needs room in the window.** The thinking is generated into the same `num_ctx` as the prompt, and generation simply *stops* at `num_ctx` (`doneReason: "length"`). Measured: a transcript summary took ~3,200 reasoning tokens; with a 5,000-token prompt (history full of earlier summaries) in an 8,192 window the reply came back **empty**. So when `isReasoningActive` (setting on and the model has the `thinking` capability — unknown capabilities count as reasoning) `promptBudget(contextLength, true)` reserves up to half the window (max `REASONING_REPLY_RESERVE` = 4096) instead of a quarter (max 2048); `useTranscriptContext` and the notes request use the same budget. If a reply still ends with `doneReason: "length"` and no content, `useGhostAI` asks again with `think: false` (keeping the reasoning shown) and the reply carries a `notice`; a partial answer cut by the window gets a "Cut off" notice. Summarize / Summary PT are `standalone` (transcript only), so repeated summaries don't pile up in their own prompts.

### Markdown replies
Assistant replies render through `Markdown.tsx`, which shows HTML built in Rust: `markdown_render` (`src-tauri/src/markdown.rs`, `pulldown-cmark` with tables, task lists and strikethrough, plus a small highlighter that emits `hljs-*` classes for keywords, strings, numbers and comments; styles in `globals.css` under `.response-content`). For the zero-network rule nothing in a reply may load or navigate: raw HTML is shown as text, links render as a dotted span with the URL as a tooltip, and images become `[image: alt]` — the output never holds `<a>`, `<img>` or `<script>` (tested in Rust), and the CSP blocks inline scripts anyway. While a reply streams, one render is in flight at a time and the newest text is rendered when it returns; until the first HTML arrives the text shows as plain text. Code blocks get a copy button (`data-copy-code`, handled by a click listener in `Markdown.tsx`). Tailwind scans `markdown.rs` for the classes it writes. User messages stay plain text.

### Built-in engine (llama.cpp)
The only model source. Settings > "Built-in engine (llama.cpp)" (and the onboarding model step) download Gemma 4 GGUFs (`LLAMACPP_CATALOG` in `src/lib/llamacpp.ts`: E2B / E4B / 12B, Q4_K_M, exact byte sizes) from huggingface.co into `<app data>/llm-models` (`models.rs`: resumable via HTTP Range into a `.download` file, size verified before the rename, one download per model; the old Electron app's folder is also searched, so its downloads are reused). Each model's vision projector (`mmproj/<model>.mmproj.Q8_0.gguf`) downloads with it, or later via "Add image support" when `LlamaCppInstalledModel.vision` is false. Downloaded models are named with the `llama.cpp/` prefix (`llama.cpp/gemma-4-E4B-it.Q4_K_M`, shown as "Gemma 4 E4B (built-in)" by `modelDisplayName`); `chat` / `chatStream` refuse any other name. `modelStatus` lists the downloaded models and reports `connected` when there is at least one. Ollama was removed (2026-12): an Ollama model name in old settings is reset to the default by `mergeSettings`, and the `ollamaBaseUrl` / `embeddingModel` settings are dropped.

**In process:** llama.cpp is compiled into the app (`llama-cpp-2`, Metal + `mtmd` on macOS); `engine.rs` has one thread own the loaded model, serves requests one at a time, reuses the cached prompt prefix (follow-ups start almost at once), reloads when the file or the window changes and unloads after 10 minutes idle (`IDLE_UNLOAD`). `gemma.rs` formats Gemma 4's prompt (checked against the official template; control markers such as `<|turn>` inside a message, document or transcript are escaped, so they can't open a system turn) and splits reasoning from the answer. Images go through `mtmd` with the vision projector. Sampling: temperature 1, top_k 64, top_p 0.95. (The Electron app couldn't do this: Electron's `malloc` is Chromium's PartitionAlloc, which aborts on llama.cpp's multi-GB buffers, so it ran a separate `llama-server`.)

### Documents (local retrieval)
The user adds files in the Documents panel (title-bar paperclip). `docs_add` (`docs.rs`) reads them in Rust — PDF text via `pdf-extract` in a worker process (see below), .txt/.md as UTF-8; ≤15 MB, scanned PDFs without text are rejected — and `DocumentStore` (`src-tauri/src/documents.rs`) splits them with `chunk_text` (~600-char excerpts; Markdown headings are hard boundaries and each excerpt is prefixed with its section title, so an excerpt stays on one topic; a heading over 200 characters is treated as text, since repeating it in every excerpt could use up all the memory) and saves `<app data>/documents/index.json` (written atomically, mode 0600 in a 0700 folder, and encrypted with AES-256-GCM using the same Keychain key as the sessions, `vault::seal`; an index that can't be decrypted is never overwritten; older plain-text indexes are encrypted as soon as they load with a key; without a key — no key store, or Keychain access denied — nothing is written: added documents work until the app quits and the panel says so; older indexes with embeddings load fine, the embeddings are dropped on the next save). Search is keyword-only: no embedding model, nothing leaves the app.

**PDFs are read in a separate process** (`pdf.rs`): PDFs come from other people, and the parser can overflow the stack (an abort `catch_unwind` can't catch) or inflate a few MB into many GB. `docs::read` starts the app's own executable with `pdf::WORKER_ARG`; `main` sees it before creating any window or state, reads the PDF from stdin, writes the text to stdout and exits. The worker stops itself above 1 GB of memory or 60 s. Never call `pdf_extract` elsewhere (checked by `pdfIsolation.test.ts`).

On every non-standalone request `useGhostAI` calls `docsSearch` with the message plus the recent transcript tail and the documents' token share. **When all enabled documents fit in that share** (a CV plus a job description, typically) they are sent in full, in document order — a conversational question ("why are you a good fit?") often shares no words with a CV, so ranking would drop exactly what's needed. Otherwise excerpts are ranked in Rust (`rank_chunks`): BM25 over stopword-filtered, accent-free, plural-stripped tokens (EN/PT/ES), scores normalized by the best one; near-duplicates of a better-ranked excerpt (word overlap ≥ 85%) are skipped so repeated text can't crowd out the rest. The top excerpts that fit `DOCUMENTS_SHARE` (25%) of the prompt budget go in as a system message (labeled by file name, "don't invent beyond them") before the chat history is fitted, and the reply records `sources`. Meeting notes (standalone) skip documents. A failed search never blocks the reply. Documents can be turned off without being removed.

### Session history (opt-in)
`settings.saveSessions` is **off by default**: nothing is written until the user turns on "Save sessions" (History panel, clock icon in the title bar) or Settings > Privacy > "Save session history". While on, `useSessionHistory` (called by `Overlay`) saves the current session — formatted transcript (speaker names applied), chat messages, model and preset name — through `sessionsSave`, 1s after the last change and never while a reply is streaming. **Titles:** a session starts with a quick title (first question, else the first transcript words, `sessionTitle`); once it holds `AI_TITLE_MIN_CHARS` (120) of text and a model is downloaded, `suggestSessionTitle` (`src/lib/filename.ts`, `think: false`, chat `num_ctx` so the model isn't reloaded) asks for a 3–7-word title in the conversation's language from `titleSource` (the latest meeting notes, else the questions + transcript, head and tail within 3,000 chars), cleaned by `cleanTitle`, and the session is saved again with it. It's renewed each time the session's text doubles (`shouldRetitle`); a failed attempt keeps the quick title and waits for more text. Messages are stored by `toSessionMessages` (`src/lib/sessions.ts`) without screenshots (`hadScreenshot: true` instead) or reasoning. A session gets its UUID on the first save; clearing the chat or the transcript starts a new one, so the saved session keeps what was cleared. Deleting the session that is still open (one, or Delete all) doesn't bring it back: `SessionStore` (`src-tauri/src/sessions.rs`) remembers ids deleted this run and refuses to save them (`{ deleted: true }`), and `useSessionHistory` then starts a new session that leaves out what the deleted one held (its last saved messages and transcript prefix) — only newer content is saved. `SessionStore` (`src-tauri/src/sessions.rs`) runs `sanitize` on save and load — it rebuilds each message from the allowed fields, so a screenshot or reasoning can't reach the disk whatever the UI sends; ids must be UUIDs so they can't name other paths — and keeps the sessions in memory for search; `vault.rs` writes one encrypted file per session to `<app data>/sessions/<uuid>` (atomic, 0600 in a 0700 folder). Search is case- and accent-insensitive, matches all words across title, transcript and messages, and returns a snippet cut from the original text. The History panel opens a session read-only (transcript + messages via `MessageBubble`, notes keep Save .md), exports it as Markdown (`sessions_markdown`), deletes one or deletes all — both need a second click (`useConfirmClick`: the button turns red and disarms on blur or after 4 s). A delete succeeds only when the file is gone: `SessionStore::delete` / `delete_all` remove the files first, keep listing a session whose file couldn't be removed and return `{ success: false, error }`, which the panel shows (`DocumentStore::remove` does the same for a document's text). Turning saving off doesn't delete anything. **Encrypted:** AES-256-GCM per file, with a 256-bit key created on first use in the macOS Keychain (item "Ghost AI Sessions"; `GHOST_TEST_SESSION_KEY` stands in for it only in debug builds, `vault::test_key` — a release build ignores it so nobody can plant a known key through the environment). Without the key nothing is saved (`sessionsStatus` reports `encrypted: false` and the History panel warns); files that can't be decrypted are skipped, not deleted — Delete all removes them too. macOS asks once for Keychain access (Always Allow), again when the app's signature changes.

**Import from the Electron app:** the History panel shows Import when `ghostAPI.sessionsLegacy` counts some. `legacy.rs` finds `<Electron app data>/sessions/*.json`, decrypts its `safeStorage` data (Chromium OSCrypt v10: PBKDF2-HMAC-SHA1 "saltysalt" ×1003 → AES-128-CBC, IV of spaces) with the password from the Keychain items "ghost-ai Safe Storage" / "Ghost AI Safe Storage" — read only on Import, accounts first and then each password (macOS refuses a search that returns all passwords at once) — and `sessions_legacy_import` (`SessionStore::import`) sanitizes and saves each one, skipping ids that already exist; imported ids go to `electron-imported.json` so a session deleted here isn't offered again. Import leaves the Electron files in place; deleting an imported session (or Delete all) also deletes its Electron copy (`legacy::remove_copies`), and if that fails the session stays listed with the error. Electron sessions never imported are not touched.

### macOS 27 look (window, toolbar, type scale)
- **Window**: 560×760 by default at the top-right of the primary work area (`defaultWindowBounds`, shrunk on small screens), min 460×480. Corners and the window border come from macOS (`roundedCorners`); the page draws none. The surface (`.glass`) is the native `under-window` vibrancy with a light/dark tint (`--tint`, `--tint-alpha`) so text stays legible, as macOS 27's more diffused glass.
- **Toolbar** (`.toolbar` in `globals.css`): 52pt unified toolbar, traffic lights centered in it (`TRAFFIC_LIGHT_POSITION`), 88px left inset. Every panel header uses it. In the Overlay: title "Ghost AI" with the model as subtitle, the context meter, then icon buttons (`.tool-btn`, 26pt, 15pt glyphs) grouped in glass capsules (`.tool-group`): view (compact, documents, history) · preset/model · capture · save/clear · settings/help. The 560pt width is what fits all eleven at this size — don't add a toolbar button without making room.
- **Type scale** (Tailwind `fontSize`, rem-based): `text-footnote` 10pt, `text-subhead` 11pt, `text-callout` 12pt, `text-body` 13pt, `text-title3` 15pt at the default `fontSize` 13. `html` font-size is `settings.fontSize`, so the Font size setting scales the whole UI; `mergeSettings` keeps it within 11–17 (`FONT_SIZE_MIN/MAX`). Don't use fixed `text-[Npx]` sizes (they ignore the setting) or anything below `text-footnote`. Labels are sentence case (no uppercase tracking).
- **Shapes**: push buttons, segmented controls, toggles and the chat field are capsules (`rounded-full`); cards/bubbles `rounded-xl`, code blocks `rounded-lg`. Settings sections are grouped inset boxes like System Settings.

### Compact mode
A small card (`CompactView`, 400×180) showing only the latest assistant reply (Markdown, following a streaming reply; the reasoning tail while thinking). `App` switches to the `compact` view from the title-bar button, the `compactMode` shortcut (`toggle-compact` event) or the tray; an effect calls `setCompactMode` (`set_compact_mode`), which saves the window bounds and applies `compactBounds` (top-right corner of the window, clamped to that display's work area) and hides the macOS traffic lights (they'd cover the card's toolbar, and the red one would quit mid-call), restoring both on exit. The window's minimum size is lifted while compact (the card is smaller than it) and restored on exit. The card is click-through: it calls `setIgnoreMouse(true)` (mouse movement still reaches the page) and its toolbar (drag handle + expand) switches the mouse back on while hovered. The Overlay stays mounted underneath, so recording, Auto and Questions keep running. `AudioCapture` reports the capture through `onRecordingChange` (`RecordingInfo`: `startedAt`, `error`) to `App`, and the card's toolbar shows "Recording 12:34", "Not recording" or "Recording problem" with the error under it (a capture that Rust gave up restarting would otherwise go unnoticed).

### First-run setup (onboarding)
`Onboarding.tsx` opens when `settings.onboardingCompleted` is false — new users only: `mergeSettings` sets it to true for settings saved before it existed. Steps come from `setupSteps` (`src/lib/onboarding.ts`): a downloaded Gemma 4 model (the step lists the catalog with Download buttons), microphone (optional), Screen Recording (optional — needed for system audio and screenshots) and the Whisper model. Finish is enabled once the required ones are done; Skip is always available; Help has "Run setup again". Permissions are polled every 2s (they change in System Settings); the mic uses `request_mic_permission`, Screen Recording has no prompt API so the step opens its privacy pane (`open_privacy_settings`, fixed URLs). The Whisper step only selects the model and shows progress — the hidden Overlay's `AudioCapture` does the loading.

### Context meter
`useGhostAI` records `contextUsage` for each request (estimated prompt tokens, `promptBudget`, window size, chat messages dropped by `fitHistoryToBudget`). `Overlay` shows it as a thin bar next to the model name (accent < 70%, amber < 90%, red beyond), with the numbers in its tooltip.

### Prompt presets
`src/lib/presets.ts` defines the `Preset` built-ins and pure CRUD helpers (`createPreset`, `duplicatePreset`, `renamePreset`, `updatePreset`, `deletePreset`, `restorePreset`). Built-ins are recognized by id: they can be edited and restored but `deletePreset` is a no-op for them, and `mergePresets` re-adds any that are missing from the stored list (an edited stored copy wins). `getActivePreset(settings)` feeds `useGhostAI` (system prompt) and `Overlay` (Suggest reply/Auto template and the quick-action pills, which replace the old fixed Summarize / Suggest reply / Next steps). The preset editor in `Settings.tsx` edits a local copy, committed only on Save; the title-bar preset dropdown calls `updateSettings({ activePresetId })`.

### Meeting notes
Notes are generated through the normal streaming `sendMessage` so they appear in the chat. `buildMeetingNotesRequest(context, contextLength)` (`src/lib/notes.ts`) puts the format rules in a one-off system prompt (sections Summary / Key decisions / Action items / Open questions; action items as `- [ ] task — owner`, owners taken from the You/A/B/C labels detected in the transcript; written in the conversation's language via `notesLanguage()` — the chosen `transcriptionLanguage`, English for `.en` models, or the transcript's own language on Auto-detect — while the section headings stay in English), and trims the transcript context so instructions + context + request fit `promptBudget`. The reply is tagged `kind: 'notes'`; its **Save .md** button wraps it with `notesDocument()` (title + date/model/preset line) and saves via `saveConversation` with `format: 'md'`, reusing the shared AI file-name helper (`suggestFilename` in `src/lib/filename.ts`).

### Speech coach
The **Coach** button reviews the grammar of what the user said. `AudioCapture` keeps the mic-channel phrases apart (`mySpeech`, by `channel`, so it works with Speakers off too; an echo retraction removes the last one; Clear and a new recording reset it) and hands them to `Overlay`, which builds the request with `buildSpeechCoachRequest` (`src/lib/coach.ts`): a one-off system prompt (speech-recognition text, so punctuation and likely transcription errors are ignored; informal speech is fine; at most 8 corrections quoting the user's words; headings and explanations in pt-BR, corrections in the language spoken; sections Resumo / Correções / Dicas / Vícios de linguagem), the speech trimmed from the start to fit `promptBudget`, and the filler words counted locally (`countFillers`, EN/PT, longest phrase first, only repeated ones). Sent `standalone` (no chat history, no documents). The button is disabled until there is mic speech.

### Audio capture (Rust) + VAD segmenter
`capture.rs` captures the microphone (`cpal`) and system audio (ScreenCaptureKit, macOS 13+; excludes the app's own audio) and turns each channel into 16 kHz mono. Each channel goes through a VAD segmenter (`segmenter.rs`): 20 ms frames, RMS vs an adaptive noise floor (starts at 0, falls fast in silence, rises slowly during speech), 200 ms pre-roll, segment closes after ~700 ms of silence or at `transcriptionInterval` (forced cuts happen at the quietest frame of the last second). Closed segments go into a serial queue (`listen.rs`) transcribed one at a time in spoken order, then sent as `listen-event`s. Stop and restarts flush the open segment first. Changing the interval in Settings updates running segmenters.

**Restarts:** a dropped capture restarts by itself without clearing the transcript, Auto or the duration (`schedule_restart` in `main.rs`): on a capture error (ScreenCaptureKit stops streams, e.g. after ~20 minutes) or when the mic delivers nothing for 5 s; at most 3 a minute.

**No unattended recording:** the capture lives in Rust, so it would outlive the page that shows it. When the main window's page loads again (`unattended_guard`) or its WebKit process dies (`page_process_died`, macOS, which also reloads the page), `stop_unattended` in `main.rs` stops the capture, drops the audio not yet transcribed (`Pipeline::discard`) and aborts streaming replies. Checked by `unattendedRecording.test.ts`.

**Microphone permission:** macOS doesn't fail a capture without the Microphone permission — it delivers exact zeros. So `useNativeAudioGraph.start` calls `requestMicPermission` before a Mic/Both recording (the prompt shows the first time; denied stops with an error), and `watch_capture` emits a warning `listen-event` once if the mic has sent only exact zeros for 4 s since the recording started (never after it delivered real sound).

### Whisper model and language selection
`settings.whisperModel` picks one of `WHISPER_MODELS` (`src/lib/whisper.ts`: tiny/base/small, each multilingual or `.en`; ggml downloads of ~78 MB / ~148 MB / ~488 MB from huggingface.co into `<app data>/whisper-models`). `whisper_load` only accepts ids from that list and keeps one model loaded; progress goes out on `whisper-progress`. Transcription runs in Rust (whisper.cpp, compiled by `build.rs` against llama.cpp's ggml — linking whisper.cpp's own ggml next to llama.cpp's fails with duplicate symbols — so both share one Metal backend). `.en` models ignore the language; `'auto'` detects per phrase.

In the UI, `useWhisper(model)` reports `needsReload` when the loaded model differs from the selected one. `AudioCapture` reloads right away when idle; while recording it shows a notice and reloads after Stop. A language change applies to the next phrase. Whisper isn't loaded until persisted settings are in (`canLoadWhisper` ← `settingsLoaded`) so the default model isn't downloaded when another one was saved.

### Settings persistence
Settings are stored as `<app data>/settings.json` (`settings_load` / `settings_save` over `src-tauri/src/settings.rs`: written atomically, mode 0600 in a 0700 folder since presets can hold personal prompts; only a JSON object of at most 1 MB is saved or loaded; a file left readable by an older version is tightened when read; on the first run the old Electron app's file is read, never changed, if there's none). A settings file that can't be used (empty, cut short, not an object, over 1 MB) is moved to `settings.damaged.json` and the defaults apply: it never falls back to the Electron file, whose old choices could turn "Save sessions" on or "Hide from screen sharing" off, and `settings_load` returns `damaged: true` so the overlay says so. `vault::write_private` syncs to disk before the rename, so a power cut doesn't leave an empty file. The app data folder itself is set to 0700 at startup. Rust stores the object as-is; the UI owns the schema. On load, `mergeSettings(DEFAULT_SETTINGS, stored)` (`src/lib/settings.ts`) keeps only known keys whose type matches the default, so fields added later get defaults and obsolete ones (the legacy `language`, the old top-level `systemPrompt`/`suggestReplyPrompt`) are dropped; it also validates the Whisper model/language and the active preset id. `useGhostAI` doesn't save until the load finished (`settingsLoaded`), then saves on every change. The "auto-select first model" also waits for the load, so it can't be overwritten by it.

### Transcript box is resizable via CSS `resize-y`
The transcript div uses `resize-y` with Tailwind classes (`h-24 min-h-[48px] max-h-[480px]`) instead of a React-controlled `style.height`. This is intentional: setting height via a React style prop would reset the user's drag on every re-render (which happens frequently during transcription). The native resize handle writes inline style directly to the DOM, bypassing React's reconciler.

### Model and preset switching from the title bar
`Overlay.tsx` receives `models` (from `useGhostAI`) and `updateSettings` props. The model-switcher dropdown calls `updateSettings({ selectedModel })` directly — no navigation to Settings required. The preset switcher next to it uses the same dropdown pattern (and `useClickOutside`) with `updateSettings({ activePresetId })`.

### Auto mode (`useAutoSend`)
The timer is an effect on `[enabled, recording, interval]`, so it stops during a stream auto-restart and resumes after, and a new interval (10-120s) restarts it without reloading Whisper. The transcript getter and the send callback are read through refs, so the timer never sees stale values. Each tick sends only `transcriptDelta` since the last accepted send; a declined send (reply still streaming) is retried on the next tick.

### Tray and crop window
`desktop.rs` builds the menu-bar tray (no Dock icon in the packaged app); its labels show the configured shortcuts and its Screenshot items run the same action as the shortcuts. The crop flow (`screenshot_crop`) captures the display under the pointer, opens the same app page in a second window labeled `crop` (`src/platform/CropOverlay.tsx`, background preview from `crop_preview` as JPEG to keep Retina captures small), hides the main window during selection, cuts the crop from the native-resolution image (`crop_finish`) and restores the window on finish. Screenshots use ScreenCaptureKit and need macOS 14+.

### App icon
`src-tauri/icons/icon.svg` is the source (macOS grid: 824 px rounded square in 1024). After changing it, run `npx tauri icon src-tauri/icons/icon.svg -o /tmp/icons` and copy only `32x32.png`, `128x128.png`, `icon.png` and `icon.icns` back (the command also writes Windows/iOS/Android files the app doesn't use). `tray.png` is separate and stays a plain dot on purpose: the menu bar is visible in screen shares.

### Screen-sharing protection
`settings.hideFromScreenShare` (default **on**) sets content protection on every window of the app (`window_action` `contentProtection` → `desktop::set_hidden_from_capture`): the main window (also set when it is created, so the overlay never flashes into a share) and the screenshot crop overlay, which is built with the current setting — a full-screen overlay seen by the call would give Ghost AI away. A new window must follow the setting too (`captureProtection.test.ts`). It hides the window from screen sharing, recordings and screenshots taken by other apps — and from Ghost AI's own screenshots (a plus: the overlay doesn't cover what's being analyzed). It also blanks the window for tools that capture it (e.g. UI automation screenshots); turn it off in Settings > Privacy when that's needed.

### Configurable global shortcuts
`settings.shortcuts` holds accelerators (Electron/Tauri syntax, e.g. `CommandOrControl+Shift+G`) (`src/lib/shortcuts.ts`: defaults, `isValidAccelerator` — at least one non-Shift modifier unless it's an F-key, `acceleratorFromKeyEvent` — uses `KeyboardEvent.code`, so Option doesn't turn G into ©, `formatAccelerator` for labels). The app registers the defaults at startup (`tauri-plugin-global-shortcut`, `desktop.rs`); once settings load, `useGhostAI` sends the stored ones via `shortcutsUpdate`, which re-registers everything and returns the actions that failed (when another app owns the combination) — Settings shows "In use by another app". Duplicates block Save. While a recorder is active, `shortcutsSuspend` unregisters them so pressing the old combination doesn't fire it. Labels in the Overlay, Help, ChatInput placeholder and tray all follow the setting.

### Content-Security-Policy
`src-tauri/tauri.conf.json` sets the CSP (`csp` / `devCsp`). Production: `default-src 'none'`, `script-src 'self'`, images `self data: blob:` (screenshots), and `connect-src` only Tauri's IPC (`ipc:`, `http://ipc.localhost`) — the UI never touches the network; Downloads go through Rust (only huggingface.co); the app opens no other connection, not even to localhost. Dev adds what Vite needs on 127.0.0.1:5174. If the UI ever needs a new source, add it there deliberately.

### Network policy (zero data leaving the machine)
The app reaches the internet for one thing only: **model downloads the user asked for** (built-in Gemma, Whisper, speaker model), from huggingface.co. Enforced in Rust, not only in the UI:
- `models.rs` `download_file`: HTTPS only, and every redirect must stay on `huggingface.co` / `*.huggingface.co` / `*.hf.co` (`is_download_host`); no Referer. Every catalog file (Gemma + vision projector, Whisper, speaker model) has a pinned SHA-256 (Hugging Face's LFS oid); `download_file` deletes the file instead of renaming it into place when the hash differs. A new catalog entry needs its `sha256` (from `https://huggingface.co/api/models/<repo>/tree/main`, field `lfs.oid`).
- `whisper_load` / `speaker_load` never download unless called with `allowDownload: true`, which only a Download/Retry click passes. Nothing downloads at startup or on a settings change.
- No other HTTP client: `models.rs` is the only Rust file that may open a connection (checked by `networkPolicy.test.ts`).
- Copied text stays on this Mac: `copy_text` writes the clipboard with `NSPasteboardContentsCurrentHostOnly` (`macos.rs` `copy_text_local`), so Universal Clipboard doesn't offer it to other devices. Cmd+C / Cmd+X on selected text go through it too (`src/platform/localCopy.ts`). Don't write the clipboard any other way (`localClipboard.test.ts`).
- A navigation guard plugin (`main.rs` `navigation_guard`, `navigation::is_app_page`) keeps the windows on the app's own pages.
- `src/platform/systemLookup.ts` turns off the WebView's context menu (Search with Google, Look Up, Translate, Share) and the Force Touch lookup, which can send on-screen text off the machine; only an empty text field keeps its menu (Paste). Don't re-enable the native menu: build one with the app's own items if one is needed.
- `src/__tests__/networkPolicy.test.ts` fails if the CSP gains a network source, the capabilities gain a plugin permission, UI code calls `fetch`/`XMLHttpRequest`/`WebSocket`/`window.open`, or a Rust file other than `models.rs` uses an HTTP client or socket.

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
4. **Add the button** in the button row (after Summarize/Summary PT/Notes, before Save). Capture/transcription logic belongs in Rust (`listen.rs`, `diarize.rs`) or `src/lib/`, not in the component
5. **Wire it in `Overlay.tsx`** by passing the callback with the appropriate prompt to `sendMessage()`
6. **Document in `HelpPanel.tsx`** under "Audio Buttons" section

### Adding a new backend call (Tauri command)

1. **Rust** (`src-tauri/src/main.rs`, or `desktop.rs` for window/desktop work): add a `#[tauri::command]` function, list it in `generate_handler!` **and** in `COMMANDS` in `src-tauri/build.rs`, and grant it to the window that calls it (`allow-<command-with-hyphens>` in `src-tauri/capabilities/main.json`). A command no capability grants is refused by Tauri. Events to the UI go out with `app.emit("event-name", payload)`
2. **Adapter** (`src/platform/tauri.ts`): implement the `GhostAPI` method with `invoke('command_name', { ... })` (or `listen` for events)
3. **Types** (`src/types.ts`): add the method signature to the `GhostAPI` interface
4. **Use in the UI**: call via `window.ghostAPI.newMethod()`
5. **Tests**: add a matching `vi.fn()` to `src/__tests__/setup.ts`; adapter behaviour goes in `tauriPlatform.test.tsx` (it mocks `@tauri-apps/api`); Rust logic gets unit tests in its module
6. Anything that reaches the network must stay within the Security Constraints (huggingface.co for model downloads only)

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

- **Gemma 4 gets no audio input** - Audio is always transcribed to text first by Whisper, then sent as text to the model.
- **Whisper downloads the selected model only when the user clicks Download** (onboarding or the audio bar; ~148 MB for the default base; ~78 MB tiny, ~488 MB small, ggml) from Hugging Face, cached under `<app data>/whisper-models` after that. Until then `useWhisper` reports `missing`; `loadModel()` never downloads, `downloadModel()` does.
- **Speaker model (`wavlm-base-plus-sv`) downloads only when the user clicks Download** after turning on "Speakers" (~400 MB) from Hugging Face, cached under `<app data>/whisper-models` (the old Electron app's copy is reused). It runs in the app process; audio/embeddings never leave the machine. Tuning lives in the **Speaker Separation** Settings slider (`settings.speakerThreshold`): too low merges different speakers into one, too high splits one person into many.
- **System audio on macOS requires Screen Recording permission** (not just microphone): it's captured with ScreenCaptureKit. With `npm run dev` the permissions belong to the terminal app (quit and reopen it after granting them).
- **Screenshots need macOS 14+** (ScreenCaptureKit's screenshot API); on 13 they fail with an error and the rest works.
- **macOS builds with only the Command Line Tools**: `build.rs` adds their Swift libraries and `libclang_rt.osx.a` to the link, and `.cargo/config.toml` sets the deployment target to 13.0 — don't remove them. `tauri.conf.json` sets `macOSPrivateApi`, and `Cargo.toml` must declare the matching `macos-private-api` feature, or the Tauri CLI rewrites `Cargo.toml` on every run.
- **macOS 13+ required** for system audio capture (ScreenCaptureKit).
- **Silence detection**: RMS 0.002 is the absolute floor for speech in the VAD segmenter (above an adaptive noise floor) and a final silence check before Whisper.
- **Hallucination filtering** — Whisper may hallucinate on silent/noisy input. Common hallucinations like repeated phrases or phantom text are filtered out in Rust (`whisper::is_hallucination`).
- **Window is always-on-top, floating level 1, visible on all workspaces** including fullscreen. This is intentional for overlay behavior.
- **Do NOT add any analytics, telemetry, or external API calls.** The entire project philosophy is zero data leaving the machine.
- **All user-facing text must be in English** (UI labels, button text, help descriptions, prompts). The system prompt and error messages are all English.
- **Status text uses `text-ghost-error-text` / `-warning-text` / `-success-text`**, not the raw `ghost-error` / `-warning` / `-success` (system colors for dots, fills and rings: 1.8–3:1 as text on light glass). `textContrast.test.ts` checks both.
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

The project has a Vitest test suite (`npm test`). Currently **573 tests** across 47 test files under `src/__tests__/`.

### Running tests

```bash
npm test             # Run once
npm run test:watch   # Watch mode
cd src-tauri && cargo test --release --lib   # Rust unit tests
cd src-tauri && cargo test --release --test pdf_worker   # PDF worker (needs dist/)
```

Some Rust tests use real models when env vars point at them (e.g. `GHOST_SPEAKER_MODEL` / `GHOST_SPEAKER_WAVS` in `speaker.rs`) and skip otherwise. The app also runs on Linux under Xvfb (WebKitGTK, CPU only, no system audio or screenshots) for end-to-end checks; `src-tauri/src/bin/listen.rs` and `bench.rs` test capture/Whisper/speakers and Gemma without a window.

### Test conventions

- **Framework**: Vitest + React Testing Library + `@testing-library/jest-dom`
- **`window.ghostAPI` mock**: defined in `src/__tests__/setup.ts` (all `GhostAPI` methods are vi.fn()), re-created before each test via `beforeEach`. When adding new methods to `GhostAPI`, add a matching `vi.fn()` mock to `setup.ts`.
- **Tauri APIs**: components and hooks are tested through `window.ghostAPI` mocks; the adapter (`src/platform/*.ts`) is tested with `@tauri-apps/api` mocked (`tauriPlatform.test.tsx`).
- **The engine, Whisper and the documents** live in Rust — mock their responses via `ghostAPI` mocks; Rust logic has its own unit tests.
- **Native audio**: `setup.ts` mocks `ghostAPI.nativeAudio`; `nativeAudio().emit(segment(...))` (`fixtures.ts`) plays a phrase as Rust sends it.
- **New components**: add a `src/__tests__/ComponentName.test.tsx` — see `MessageBubble.test.tsx` as a reference.
- **Settings fixtures**: use `makeSettings(overrides)` from `src/__tests__/fixtures.ts` (real defaults; `systemPrompt` / `suggestReplyPrompt` overrides go to the General preset).
- **Pure logic** in `src/lib/` gets its own `*.test.ts` (see `presets.test.ts`, `whisper.test.ts`, `notes.test.ts`, `mergeSettings.test.ts`).

## Security Constraints

- No secrets, API keys, tokens, or private data in the codebase
- No external network calls except to `huggingface.co` (model downloads, only when the user clicks Download: Whisper, the speaker model, built-in Gemma 4 models and their image support). llama.cpp and whisper.cpp run in process and open no sockets
- The UI runs under a CSP whose `connect-src` allows only Tauri's IPC (see "Content-Security-Policy"); Rust connects only to huggingface.co (`models.rs`)
- The overlay and the crop window are hidden from screen sharing by default (window content protection)
- Settings (incl. prompts) are stored only locally in `<app data>/settings.json` (0600, folder 0700, ≤1 MB); `whisper_load` only accepts model ids from `WHISPER_MODELS`
- Documents and their index stay in `<app data>/documents/` and are searched in the app; PDFs are parsed in a worker process with memory and time limits (`pdf.rs`)
- Session history is opt-in (`saveSessions` default false), stays in `<app data>/sessions/` encrypted (AES-256-GCM, key in the Keychain), and never stores screenshots; the Electron sessions' Keychain password is read only when the user clicks Import
- Tauri capabilities (`src-tauri/capabilities/`) grant the UI only the core APIs and the app's own commands, per window: `build.rs` declares every command (`AppManifest::commands`), so Tauri checks each call against the window's capability. `main.json` grants the overlay its commands; `crop.json` grants the screenshot crop overlay only `crop_preview` and `crop_finish` (no core APIs, no sessions, documents, settings, audio or downloads). Checked by `src/__tests__/commandCapabilities.test.ts`; file access goes through those commands (dialogs, app-data files), never a general filesystem API
- `package.json` has `"private": true` to prevent accidental npm publish
- GitHub Actions: every workflow declares a read-only top-level `permissions:` (a job that needs more asks for it itself), pins each action to a full commit SHA (`# vX.Y.Z` comment for the release), checks out with `persist-credentials: false` and never uses `pull_request_target`. Checked by `src/__tests__/workflowSecurity.test.ts`; to update an action, take the commit of the new tag (`git ls-remote https://github.com/<owner>/<action> refs/tags/<tag>`)
