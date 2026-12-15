// window.ghostAPI: the interface the UI talks to (src/types.ts), implemented
// over the Rust commands in src-tauri/src (main.rs, desktop.rs). Installed
// before the app renders by src/main.tsx.
//
// Everything runs in the Rust process: Gemma 4 (llama.cpp), Whisper and the
// speaker model. The app talks to no server, local or remote.

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { GhostAPI, NativeAudioEvent, LlmMessage, StreamChunk, StreamResult } from '../types'
import { SHORTCUT_ACTIONS, formatAccelerator, isMacPlatform, isValidAccelerator, type ShortcutAction, type Shortcuts } from '../lib/shortcuts'
import {
  isLlamaCppModel,
  llamaCppFileName,
  llamaCppSupportsThinking,
  toModelListEntry,
  type LlamaCppInstalledModel,
} from '../lib/llamacpp'

export const NOT_AVAILABLE = 'Not available in the Tauri version yet.'

// --- events: one Tauri listener per event, fanned out to subscribers ---

type Handler<T> = (payload: T) => void

function channel<T>(event: string) {
  const handlers = new Set<Handler<T>>()
  let ready: Promise<UnlistenFn> | null = null
  const subscribe = (handler: Handler<T>) => {
    ready ??= listen<T>(event, e => handlers.forEach(h => h(e.payload)))
    handlers.add(handler)
    return () => { handlers.delete(handler) }
  }
  // Make sure the Tauri listener exists before a request starts emitting
  const whenListening = async () => {
    ready ??= listen<T>(event, e => handlers.forEach(h => h(e.payload)))
    await ready
  }
  return { subscribe, whenListening }
}

const streamChunks = channel<StreamChunk>('builtin-chunk')
const llamaProgress = channel<{ id: string; downloaded: number; total: number }>('llamacpp-progress')
const whisperProgress = channel<{ status: string; message: string; progress: number; model?: string }>('whisper-progress')
const listenEvents = channel<NativeAudioEvent>('listen-event')
const embedProgress = channel<{ status: 'download' | 'ready' | 'error'; message: string; progress: number }>('embed-progress')
async function builtInModels() {
  try {
    const list = await invoke<{ installed: LlamaCppInstalledModel[] }>('builtin_list')
    return list.installed.map(toModelListEntry)
  } catch {
    return []
  }
}

// --- built-in engine (Gemma 4 in the app process) ---

function builtInRequest(model: string, messages: LlmMessage[], think: boolean | undefined) {
  const fileName = llamaCppFileName(model)
  if (!fileName) throw new Error('Unknown built-in model')
  // Images go to Gemma's vision projector (the Rust side says when it's missing)
  return {
    fileName,
    messages: messages.map(m => ({ role: m.role, content: m.content, ...(m.images?.length ? { images: m.images } : {}) })),
    think: think !== false && llamaCppSupportsThinking(fileName),
  }
}

// --- window dragging: the toolbar (and .drag-region) moves the window ---
// Electron did this with -webkit-app-region; WebKit ignores it. Like the CSS
// (`* { no-drag }`), only the region element itself drags, not its controls.
function installWindowDragging() {
  document.addEventListener('mousedown', e => {
    if (e.button !== 0 || !(e.target instanceof Element)) return
    if (!e.target.matches('.toolbar, .drag-region')) return
    e.preventDefault()
    void getCurrentWindow().startDragging()
  })
}

const noUnsubscribe = () => () => {}

// Shortcut, tray and screenshot events from the Rust side (src-tauri/src/desktop.rs)
const screenshotCaptured = channel<string>('screenshot-captured')
const focusInput = channel<null>('focus-input')
const openSettings = channel<null>('open-settings')
const overlayVisibility = channel<boolean>('overlay-visibility')
const toggleCompact = channel<null>('toggle-compact')

// Invalid accelerators fail here (as in Electron's registerShortcuts); the rest
// go to Rust with the labels the tray menu shows
async function updateShortcuts(shortcuts: Shortcuts): Promise<{ failed: ShortcutAction[] }> {
  const valid: Partial<Shortcuts> = {}
  const labels: Partial<Record<ShortcutAction, string>> = {}
  const invalid: ShortcutAction[] = []
  for (const { id } of SHORTCUT_ACTIONS) {
    const acc = shortcuts[id]
    if (isValidAccelerator(acc)) {
      valid[id] = acc
      labels[id] = formatAccelerator(acc, isMacPlatform())
    } else {
      invalid.push(id)
    }
  }
  const res = await invoke<{ failed: ShortcutAction[] }>('shortcuts_update', { shortcuts: valid, labels })
  return { failed: [...new Set([...invalid, ...res.failed])] }
}

export const tauriGhostAPI: GhostAPI = {
  async chat(payload) {
    try {
      const req = builtInRequest(payload.model, payload.messages, payload.think)
      const res = await invoke<StreamResult>('builtin_chat', {
        requestId: crypto.randomUUID(), ...req, numCtx: payload.options?.num_ctx, stream: false,
      })
      return res.success
        ? { success: true, message: { role: 'assistant' as const, content: res.content ?? '' } }
        : { success: false, error: res.error }
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) }
    }
  },

  async chatStream(payload) {
    try {
      const req = builtInRequest(payload.model, payload.messages, payload.think)
      await streamChunks.whenListening()
      return await invoke<StreamResult>('builtin_chat', { requestId: payload.requestId, ...req, numCtx: payload.options?.num_ctx, stream: true })
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) }
    }
  },

  async chatAbort(requestId) {
    return { aborted: await invoke<boolean>('stream_abort', { requestId }) }
  },

  async modelStatus() {
    const models = await builtInModels()
    return { connected: models.length > 0, models }
  },

  llamaCppList: () => invoke('builtin_list'),
  llamaCppDownload: async id => {
    await llamaProgress.whenListening()
    return invoke('builtin_download', { id })
  },
  llamaCppCancel: id => invoke('builtin_cancel', { id }),
  llamaCppDelete: fileName => invoke('builtin_delete', { fileName }),
  onLlamaCppProgress: cb => llamaProgress.subscribe(cb),

  // Session history: all in Rust (sessions.rs: sanitizing, search, export;
  // vault.rs: the encrypted files)
  sessionsStatus: () => invoke<{ encrypted: boolean }>('sessions_status').catch(() => ({ encrypted: false })),
  sessionsSave: session => invoke<{ success: boolean; deleted?: boolean; error?: string }>('sessions_save', { session })
    .catch((err: any) => ({ success: false, error: err?.message ?? String(err) })),
  sessionsSearch: query => invoke('sessions_search', { query: String(query ?? '') }),
  sessionsGet: id => invoke('sessions_get', { id: String(id) }),
  sessionsMarkdown: id => invoke('sessions_markdown', { id: String(id) }),
  sessionsDelete: id => invoke('sessions_delete', { id: String(id) }),
  sessionsLegacy: {
    count: () => invoke<{ count: number }>('sessions_legacy_scan').then(r => r.count, () => 0),
    import: () => invoke('sessions_legacy_import'),
  },
  sessionsDeleteAll: () => invoke('sessions_delete_all'),

  // Documents: reading, chunking, the index and keyword search in Rust (docs.rs, documents.rs)
  docsList: () => invoke('docs_list'),
  docsAdd: () => invoke('docs_add'),
  docsRemove: id => invoke('docs_remove', { id }),
  docsSetEnabled: (id, enabled) => invoke('docs_set_enabled', { id, enabled: Boolean(enabled) }),
  docsSearch: opts => invoke('docs_search', { query: String(opts.query ?? ''), k: opts.k, maxTokens: opts.maxTokens }),

  markdownRender: text => invoke<string>('markdown_render', { text: String(text ?? '') }),

  // The display under the pointer (ScreenCaptureKit, macOS 14+), without Ghost AI's windows
  captureScreenshot: () => invoke<string | null>('screenshot_capture'),
  captureScreenshotCrop: () => invoke<string | null>('screenshot_crop'),

  minimizeWindow: () => { void invoke('window_action', { action: { action: 'minimize' } }) },
  closeWindow: () => { void invoke('window_action', { action: { action: 'close' } }) },
  setIgnoreMouse: ignore => { void invoke('window_action', { action: { action: 'ignoreMouse', value: ignore } }) },
  moveWindow: (x, y) => { void invoke('window_action', { action: { action: 'move', x, y } }) },
  resizeWindow: (width, height) => { void invoke('window_action', { action: { action: 'resize', width, height } }) },
  setOpacity: opacity => { void invoke('set_opacity', { opacity }) },
  setContentProtection: enabled => { void invoke('window_action', { action: { action: 'contentProtection', value: enabled } }) },
  setCompactMode: enabled => { void invoke('set_compact_mode', { enabled }) },

  getScreenPermission: () => invoke('permission_status', { kind: 'screen' }),
  openPrivacySettings: kind => invoke('open_privacy_settings', { kind }),

  shortcutsUpdate: updateShortcuts,
  suspendShortcuts: suspend => { void invoke('shortcuts_suspend', { suspend }) },

  requestMicPermission: () => invoke('request_mic_permission'),
  getMicStatus: () => invoke('permission_status', { kind: 'microphone' }),

  whisperLoad: async (model, allowDownload = false) => {
    await whisperProgress.whenListening()
    return invoke('whisper_load', { model, allowDownload })
  },
  whisperStatus: () => invoke('whisper_status'),
  onWhisperProgress: cb => whisperProgress.subscribe(cb),

  // Speaker separation: the Rust pipeline embeds each system-audio phrase
  // once the model is loaded and labels it (diarize.rs)
  embedLoad: (allowDownload = false) => invoke('speaker_load', { allowDownload }),
  embedStatus: () => invoke('speaker_status'),
  onEmbedProgress: cb => embedProgress.subscribe(cb),

  saveConversation: payload => invoke('save_text_file', {
    content: payload.content,
    suggestedName: payload.suggestedName,
    format: payload.format ?? 'txt',
    title: payload.title,
  }),

  settingsLoad: () => invoke('settings_load'),
  settingsSave: settings => invoke('settings_save', { settings }),

  copyText: text => invoke('copy_text', { text }),

  onStreamChunk: cb => streamChunks.subscribe(cb),
  // Global shortcuts and the tray
  onScreenshotCaptured: cb => screenshotCaptured.subscribe(cb),
  onFocusInput: cb => focusInput.subscribe(() => cb()),
  onOpenSettings: cb => openSettings.subscribe(() => cb()),
  onOverlayVisibility: cb => overlayVisibility.subscribe(cb),
  onToggleCompact: cb => toggleCompact.subscribe(() => cb()),

  // Capture + Whisper in the app process (see useNativeAudioGraph)
  nativeAudio: {
    start: async opts => {
      await listenEvents.whenListening()
      await invoke('audio_start', {
        source: opts.source,
        language: opts.language,
        model: opts.model,
        maxSegmentSeconds: opts.maxSegmentSeconds,
      })
    },
    stop: () => invoke('audio_stop'),
    onEvent: cb => listenEvents.subscribe(cb),
    reset: () => invoke('transcript_reset'),
    setSpeakers: (enabled, threshold) => invoke('speakers_set', { enabled, threshold }),
    mergeSpeakers: (from, to) => invoke('speakers_merge', { from, to }),
  },
}

export function installTauriGhostAPI() {
  ;(window as any).ghostAPI = tauriGhostAPI
  installWindowDragging()
}
