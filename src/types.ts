// Type definitions for the Ghost AI API exposed via preload
import type { ShortcutAction, Shortcuts } from './lib/shortcuts'
import type { DocumentInfo, RetrievedChunk } from './lib/rag'
import type { Session, SessionSummary } from './lib/sessions'
import type { LlamaCppInstalledModel } from './lib/llamacpp'

export interface LlamaCppDownloadProgress {
  id: string
  downloaded: number
  total: number
}
export interface GhostAPI {
  // Ollama
  ollamaChat: (payload: {
    model: string
    messages: OllamaMessage[]
    baseUrl: string
    options?: OllamaOptions
    // false turns off reasoning on thinking models (qwen3, etc.) for quick
    // utility calls; ignored by models without thinking support
    think?: boolean
  }) => Promise<{ success: boolean; message?: OllamaMessage; error?: string }>

  // Chunks arrive through onStreamChunk tagged with `requestId`; the promise
  // resolves once the stream ends (aborted: stopped with ollamaAbort).
  ollamaChatStream: (payload: {
    requestId: string
    model: string
    messages: OllamaMessage[]
    baseUrl: string
    options?: OllamaOptions
    think?: boolean // false turns reasoning off; omitted = model default
  }) => Promise<StreamResult>

  ollamaAbort: (requestId: string) => Promise<{ aborted: boolean }>

  // Connection + local chat models (cloud and embedding-only models filtered
  // out) and local embedding model names, in one call
  // `models` also lists the downloaded built-in models (llama.cpp/...), and
  // `connected` is true when Ollama is up or one of them is downloaded;
  // `ollamaConnected` tells whether Ollama itself answered.
  ollamaStatus: (baseUrl: string) => Promise<{ connected: boolean; ollamaConnected?: boolean; models: OllamaModel[]; embeddingModels?: string[]; error?: string }>

  // Built-in engine (llama.cpp): downloaded GGUFs and downloads in progress
  llamaCppList: () => Promise<{ installed: LlamaCppInstalledModel[]; downloads: LlamaCppDownloadProgress[]; imageSupport?: boolean }>
  // Download a catalog model from huggingface.co (resolves when it ends)
  llamaCppDownload: (id: string) => Promise<{ success: boolean; fileName?: string; error?: string; canceled?: boolean }>
  // Stop a download; the partial file is kept and the next download resumes
  llamaCppCancel: (id: string) => Promise<{ canceled: boolean }>
  llamaCppDelete: (fileName: string) => Promise<{ success: boolean; error?: string }>
  onLlamaCppProgress: (callback: (progress: LlamaCppDownloadProgress) => void) => () => void

  // Session history (userData/sessions, written only while saveSessions is on)
  // Whether session files are encrypted (safeStorage); without it nothing is saved
  sessionsStatus: () => Promise<{ encrypted: boolean }>
  // deleted: that session was deleted in History — start a new one
  sessionsSave: (session: Session) => Promise<{ success: boolean; deleted?: boolean; error?: string }>
  // Newest first; a query keeps sessions containing all its words (with a snippet)
  sessionsSearch: (query: string) => Promise<{ sessions: SessionSummary[] }>
  sessionsGet: (id: string) => Promise<{ session: Session | null }>
  // The session as Markdown (Export .md), null if it's gone
  sessionsMarkdown: (id: string) => Promise<string | null>
  sessionsDelete: (id: string) => Promise<{ success: boolean }>
  sessionsDeleteAll: () => Promise<{ success: boolean }>
  // Sessions saved by the old Electron version (encrypted with its key)
  sessionsLegacy?: {
    count: () => Promise<number>
    // keyFound: the Electron version's key was read from the Keychain
    import: () => Promise<{ imported: number; failed: number; keyFound?: boolean; error?: string }>
  }

  // Documents: the user's files for local retrieval (stored in userData/documents)
  docsList: () => Promise<{ docs: DocumentInfo[] }>
  // Opens a file picker; embeds with the embedding model when it's installed
  docsAdd: (opts: { baseUrl: string; embeddingModel: string }) =>
    Promise<{ added: DocumentInfo[]; errors: { name: string; error: string }[]; canceled?: boolean }>
  docsRemove: (id: string) => Promise<{ docs: DocumentInfo[] }>
  docsSetEnabled: (id: string, enabled: boolean) => Promise<{ docs: DocumentInfo[] }>
  docsReindex: (opts: { baseUrl: string; embeddingModel: string }) => Promise<{ reindexed: number; error?: string }>
  // Whole documents when they fit `maxTokens`, otherwise the top-ranked excerpts
  docsSearch: (opts: { query: string; baseUrl: string; embeddingModel: string; k?: number; maxTokens?: number }) => Promise<{ chunks: RetrievedChunk[] }>

  // Screenshot
  captureScreenshot: () => Promise<string | null>
  captureScreenshotCrop: () => Promise<string | null>

  // Window
  minimizeWindow: () => void
  closeWindow: () => void
  setIgnoreMouse: (ignore: boolean) => void
  moveWindow: (x: number, y: number) => void
  resizeWindow: (width: number, height: number) => void
  setOpacity: (opacity: number) => void
  // Hide the overlay from screen sharing, recordings and other apps' screenshots
  setContentProtection: (enabled: boolean) => void
  // Shrink to / restore from the compact card (click-through via setIgnoreMouse)
  setCompactMode: (enabled: boolean) => void

  // First-run setup: Screen Recording status, and the System Settings privacy panes
  getScreenPermission: () => Promise<{ status: string }>
  openPrivacySettings: (kind: 'microphone' | 'screen') => Promise<{ opened: boolean }>

  // Global shortcuts: register the configured ones (returns those that could
  // not be registered — invalid or owned by another app); suspend while recording
  shortcutsUpdate: (shortcuts: Shortcuts) => Promise<{ failed: ShortcutAction[] }>
  suspendShortcuts: (suspend: boolean) => void

  // Microphone
  requestMicPermission: () => Promise<{ granted: boolean }>
  getMicStatus: () => Promise<{ status: string }>

  // Whisper (local transcription)
  // `model` is a Hugging Face id from WHISPER_MODELS; a different id than the
  // loaded one unloads the current pipeline and loads the new one. A model
  // that isn't downloaded answers 'missing' (no network) unless
  // `allowDownload` is true, which only a user's click may pass.
  whisperLoad: (model: string, allowDownload?: boolean) => Promise<{ status: string; model?: string; error?: string }>
  whisperStatus: () => Promise<{ status: string; model?: string; error?: string }>
  onWhisperProgress: (callback: (data: { status: string; message: string; progress: number; model?: string }) => void) => () => void

  // Speaker embedding (diarization). Downloads only with `allowDownload`
  // (a user's click); otherwise a missing model answers 'missing'.
  embedLoad: (allowDownload?: boolean) => Promise<{ status: string; error?: string }>
  embedStatus: () => Promise<{ status: string; error?: string }>
  onEmbedProgress: (callback: (data: { status: string; message: string; progress: number }) => void) => () => void

  // Save conversation / transcript (.txt) or meeting notes (.md)
  saveConversation: (payload: { content: string; suggestedName: string; format?: SaveFormat; title?: string }) =>
    Promise<{ success: boolean; canceled?: boolean; path?: string; error?: string }>

  // Settings persistence (<app data>/settings.json). `settings` is the raw stored object
  // (null on first run); the renderer merges it with DEFAULT_SETTINGS.
  settingsLoad: () => Promise<{ settings: unknown }>
  settingsSave: (settings: Settings) => Promise<{ success: boolean; error?: string }>

  // Clipboard
  copyText: (text: string) => Promise<boolean>

  // Events
  onStreamChunk: (callback: (chunk: StreamChunk) => void) => () => void
  onScreenshotCaptured: (callback: (dataUrl: string) => void) => () => void
  onFocusInput: (callback: () => void) => () => void
  onOpenSettings: (callback: () => void) => () => void
  onOverlayVisibility: (callback: (visible: boolean) => void) => () => void
  onToggleCompact: (callback: () => void) => () => void // compact-mode shortcut / tray

  // Capture, segmenting and Whisper run in the app process and phrases arrive
  // already transcribed and labeled (see useNativeAudioGraph)
  nativeAudio: NativeAudioAPI
}

export interface NativeAudioAPI {
  // `language`: a TRANSCRIPTION_LANGUAGES id; `model`: a WHISPER_MODELS id (downloaded by whisperLoad)
  start: (opts: { source: 'mic' | 'system' | 'both'; language: string; model: string; maxSegmentSeconds: number }) => Promise<void>
  // Resolves once the last phrase and the queue are transcribed
  stop: () => Promise<void>
  onEvent: (callback: (event: NativeAudioEvent) => void) => () => void
  // A new transcript (Clear): speakers and echo memory start over
  reset: () => Promise<void>
  // Speakers mode on/off and its separation threshold (applies to the next phrase)
  setSpeakers: (enabled: boolean, threshold: number) => Promise<void>
  // The user named two labels the same: `from`'s voice joins `to`
  mergeSpeakers: (from: string, to: string) => Promise<void>
}

export type NativeAudioEvent =
  | { type: 'loading' }
  | { type: 'listening'; model: string; load_ms: number }
  | { type: 'level'; channel: 'mic' | 'system'; rms: number; speaking: boolean }
  | {
      type: 'segment'
      channel: 'mic' | 'system'
      text: string
      language: string
      audio_ms: number
      transcribe_ms: number
      queued: number
      ended_at: number
      // 'You', 'A', 'B'…, 'Other' while Speakers is on (clustered in Rust)
      speaker?: string
      // a system phrase that reads as a question (Questions mode)
      question?: boolean
      // mic text shown just before that was this phrase's echo (Both mode)
      retract?: string
    }
  | { type: 'skipped'; channel: 'mic' | 'system'; reason: string }
  | { type: 'error'; message: string }
  | { type: 'stopped' }

export type SaveFormat = 'txt' | 'md'

export interface StreamChunk {
  requestId: string
  content: string
  thinking: string
}

export interface StreamResult {
  success: boolean
  content?: string
  thinking?: string
  doneReason?: string // 'length' = stopped because num_ctx ran out
  aborted?: boolean
  error?: string
}

export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  images?: string[]
}

// Subset of Ollama's per-request runtime options that Ghost AI sets.
export interface OllamaOptions {
  num_ctx?: number // context window in tokens; Ollama's own default is small (2048-4096)
}

export interface OllamaModel {
  name: string
  size: number
  digest: string
  modified_at: string
  capabilities?: string[] // e.g. 'thinking', 'vision'
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  isStreaming?: boolean
  screenshot?: string
  thinking?: string // the model's reasoning, shown collapsed above the reply
  stopped?: boolean // generation was stopped by the user
  sources?: string[] // documents whose excerpts were sent with this request
  notice?: string // something the user should know about this reply (e.g. cut off by the context window)
  kind?: 'notes' // assistant reply holding meeting notes (offers Save .md)
}

export interface QuickAction {
  label: string
  prompt: string
}

export interface Preset {
  id: string
  name: string
  systemPrompt: string
  suggestReplyPrompt: string // '{{transcript}}' is replaced with the excerpt to answer
  quickActions: QuickAction[]
}

export interface Settings {
  ollamaBaseUrl: string
  selectedModel: string
  opacity: number
  fontSize: number
  transcriptionInterval: number
  speakerThreshold: number // cosine-similarity threshold for speaker separation (0.5-0.95)
  contextLength: number // Ollama num_ctx (tokens) — also the budget for history + transcript
  whisperModel: string // Hugging Face id, one of WHISPER_MODELS
  transcriptionLanguage: string // 'auto' or a Whisper language name ('english', 'portuguese', ...)
  presets: Preset[] // prompt presets (built-ins first)
  activePresetId: string // supplies the system prompt, Suggest reply template and quick actions
  reasoning: boolean // let thinking models reason (default true); false sends think: false
  shortcuts: Shortcuts // global shortcuts (Electron accelerators)
  hideFromScreenShare: boolean // content protection: overlay invisible to screen sharing (default true)
  onboardingCompleted: boolean // first-run setup finished or skipped
  embeddingModel: string // Ollama embedding model for document retrieval (keyword search when not installed)
  saveSessions: boolean // keep transcript + chat + notes in session history (default false)
}

declare global {
  interface Window {
    ghostAPI: GhostAPI
  }
}
