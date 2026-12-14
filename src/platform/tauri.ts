// window.ghostAPI on Tauri: the same interface the Electron preload exposes,
// implemented over the Rust commands in src-tauri/src/main.rs. Loaded before
// the app by src/main.tauri.tsx; the components don't know which shell runs.
//
// Ollama's protocol stays here in TypeScript (src/lib/ollama.ts, as in the
// Electron main process); the Rust side only performs the HTTP, and only to a
// local URL. Gemma 4 (built-in) and Whisper run in the Rust process.
//
// Not ported yet: documents, session history and speaker separation. They
// answer "not available" so the UI keeps working.

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { GhostAPI, NativeAudioEvent, OllamaMessage, StreamChunk, StreamResult } from '../types'
import { SHORTCUT_ACTIONS, formatAccelerator, isMacPlatform, isValidAccelerator, type ShortcutAction, type Shortcuts } from '../lib/shortcuts'
import {
  CLOUD_MODEL_ERROR,
  REMOTE_OLLAMA_ERROR,
  isCloudModel,
  isEmbeddingModel,
  isLocalOllamaUrl,
  normalizeOllamaUrl,
  parseStreamLine,
  type OllamaTagModel,
} from '../lib/ollama'
import {
  isLlamaCppModel,
  llamaCppFileName,
  llamaCppSupportsThinking,
  toModelListEntry,
  type LlamaCppInstalledModel,
} from '../lib/llamacpp'
import { embeddingPrefix, findModel } from '../lib/rag'
import { TauriDocumentStore, type Embedder } from './tauriDocuments'
import { TauriSessionStore } from './tauriSessions'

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
const httpLines = channel<{ requestId: string; line: string }>('http-line')
const llamaProgress = channel<{ id: string; downloaded: number; total: number }>('llamacpp-progress')
const whisperProgress = channel<{ status: string; message: string; progress: number; model?: string }>('whisper-progress')
const listenEvents = channel<NativeAudioEvent>('listen-event')
const embedProgress = channel<{ status: 'download' | 'ready' | 'error'; message: string; progress: number }>('embed-progress')
// Ollama chunks are parsed here and handed to the same subscribers as the built-in ones
const chunkSubscribers = new Set<Handler<StreamChunk>>()
streamChunks.subscribe(chunk => chunkSubscribers.forEach(h => h(chunk)))

// --- Ollama over the app's local-only HTTP ---

interface HttpResponse { ok: boolean; status: number; body: string; error?: string }

// Names of cloud models seen in the last /api/tags (requests to them are refused)
let cloudModelNames = new Set<string>()
let embeddingModelNames: string[] = []

function blockedOllamaRequest(baseUrl: unknown, model: unknown): string | null {
  if (!isLocalOllamaUrl(baseUrl)) return REMOTE_OLLAMA_ERROR
  if (typeof model === 'string' && (isCloudModel(model) || cloudModelNames.has(model))) return CLOUD_MODEL_ERROR
  return null
}

function ollamaError(status: number, body: string): string {
  let msg = body
  try { msg = JSON.parse(body).error || body } catch {}
  return `Ollama ${status}: ${msg || 'request failed'}`
}

// Ollama embeddings for documents (the installed model matching the setting), or none
function ollamaEmbedder(baseUrl: string, model: string): { embed: Embedder; model: string | null } {
  const installed = findModel(embeddingModelNames.map(name => ({ name })), model)?.name
  if (!installed || blockedOllamaRequest(baseUrl, installed)) return { embed: null, model: null }
  const embed = async (texts: string[], kind: 'query' | 'document') => {
    const prefix = embeddingPrefix(installed, kind)
    const res = await invoke<HttpResponse>('local_http', {
      url: `${normalizeOllamaUrl(baseUrl)}/api/embed`,
      method: 'POST',
      body: JSON.stringify({ model: installed, input: texts.map(t => prefix + t) }),
    })
    if (res.error) throw new Error(res.error)
    if (!res.ok) throw new Error(ollamaError(res.status, res.body))
    const data = JSON.parse(res.body)
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) throw new Error('Unexpected embedding response')
    return data.embeddings as number[][]
  }
  return { embed, model: installed }
}

const sessions = new TauriSessionStore()
const documents = new TauriDocumentStore()

async function ollamaStatus(baseUrl: string) {
  if (!isLocalOllamaUrl(baseUrl)) return { connected: false, models: [], error: REMOTE_OLLAMA_ERROR }
  const res = await invoke<HttpResponse>('local_http', { url: `${normalizeOllamaUrl(baseUrl)}/api/tags`, method: 'GET', timeoutMs: 3000 })
  if (!res.ok) return { connected: false, models: [] }
  try {
    const data = JSON.parse(res.body)
    const all: OllamaTagModel[] = Array.isArray(data.models) ? data.models : []
    cloudModelNames = new Set(all.filter(m => isCloudModel(m)).map(m => m.name))
    const local = all.filter(m => !isCloudModel(m))
    embeddingModelNames = local.filter(m => isEmbeddingModel(m)).map(m => m.name)
    return { connected: true, models: local.filter(m => !isEmbeddingModel(m)) as any[], embeddingModels: embeddingModelNames }
  } catch {
    return { connected: false, models: [] }
  }
}

async function builtInModels() {
  try {
    const list = await invoke<{ installed: LlamaCppInstalledModel[] }>('builtin_list')
    return list.installed.map(toModelListEntry)
  } catch {
    return []
  }
}

// --- built-in engine (Gemma 4 in the app process) ---

function builtInRequest(model: string, messages: OllamaMessage[], think: boolean | undefined) {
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
  async ollamaChat(payload) {
    if (isLlamaCppModel(payload.model)) {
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
    }
    const blocked = blockedOllamaRequest(payload.baseUrl, payload.model)
    if (blocked) return { success: false, error: blocked }
    const res = await invoke<HttpResponse>('local_http', {
      url: `${normalizeOllamaUrl(payload.baseUrl)}/api/chat`,
      method: 'POST',
      body: JSON.stringify({
        model: payload.model,
        messages: payload.messages,
        stream: false,
        ...(payload.think !== undefined ? { think: payload.think } : {}),
        ...(payload.options ? { options: payload.options } : {}),
      }),
    })
    if (res.error) return { success: false, error: res.error }
    if (!res.ok) return { success: false, error: ollamaError(res.status, res.body) }
    try {
      return { success: true, message: JSON.parse(res.body).message }
    } catch {
      return { success: false, error: 'Unexpected response from Ollama' }
    }
  },

  async ollamaChatStream(payload) {
    const { requestId } = payload
    if (isLlamaCppModel(payload.model)) {
      try {
        const req = builtInRequest(payload.model, payload.messages, payload.think)
        await streamChunks.whenListening()
        return await invoke<StreamResult>('builtin_chat', { requestId, ...req, numCtx: payload.options?.num_ctx, stream: true })
      } catch (err: any) {
        return { success: false, error: err?.message ?? String(err) }
      }
    }
    const blocked = blockedOllamaRequest(payload.baseUrl, payload.model)
    if (blocked) return { success: false, error: blocked }

    let content = ''
    let thinking = ''
    let doneReason: string | undefined
    let streamError: string | undefined
    const unsubscribe = httpLines.subscribe(({ requestId: id, line: raw }) => {
      if (id !== requestId || streamError) return
      const line = parseStreamLine(raw)
      if (!line) return
      if (line.error) {
        streamError = line.error
        void invoke('stream_abort', { requestId })
        return
      }
      if (line.doneReason) doneReason = line.doneReason
      if (!line.content && !line.thinking) return
      content += line.content
      thinking += line.thinking
      const chunk = { requestId, content: line.content, thinking: line.thinking }
      chunkSubscribers.forEach(h => h(chunk))
    })
    try {
      await httpLines.whenListening()
      const res = await invoke<{ ok: boolean; status: number; body: string; aborted: boolean; error?: string }>('local_http_stream', {
        requestId,
        url: `${normalizeOllamaUrl(payload.baseUrl)}/api/chat`,
        body: JSON.stringify({
          model: payload.model,
          messages: payload.messages,
          stream: true,
          ...(payload.think === false ? { think: false } : {}),
          ...(payload.options ? { options: payload.options } : {}),
        }),
      })
      if (streamError) return { success: false, error: streamError, content, thinking }
      if (res.aborted) return { success: true, aborted: true, content, thinking }
      if (res.error) return { success: false, error: res.error, content, thinking }
      if (!res.ok) return { success: false, error: ollamaError(res.status, res.body), content, thinking }
      return { success: true, content, thinking, doneReason }
    } finally {
      unsubscribe()
    }
  },

  async ollamaAbort(requestId) {
    return { aborted: await invoke<boolean>('stream_abort', { requestId }) }
  },

  async ollamaStatus(baseUrl) {
    const [status, builtIn] = await Promise.all([ollamaStatus(baseUrl), builtInModels()])
    return {
      ...status,
      connected: status.connected || builtIn.length > 0,
      models: [...status.models, ...builtIn],
      ollamaConnected: status.connected,
    }
  },

  llamaCppList: () => invoke('builtin_list'),
  llamaCppDownload: async id => {
    await llamaProgress.whenListening()
    return invoke('builtin_download', { id })
  },
  llamaCppCancel: id => invoke('builtin_cancel', { id }),
  llamaCppDelete: fileName => invoke('builtin_delete', { fileName }),
  onLlamaCppProgress: cb => llamaProgress.subscribe(cb),

  // Session history: encrypted files in Rust (vault.rs), rules in tauriSessions.ts
  sessionsStatus: () => sessions.status(),
  sessionsSave: async session => {
    try {
      return await sessions.save(session)
    } catch (err: any) {
      return { success: false, error: err?.message ?? String(err) }
    }
  },
  sessionsSearch: async query => ({ sessions: await sessions.search(String(query ?? '')) }),
  sessionsGet: async id => ({ session: await sessions.get(id) }),
  sessionsDelete: async id => {
    await sessions.delete(id)
    return { success: true }
  },
  sessionsLegacy: {
    count: () => sessions.legacyCount(),
    import: () => sessions.importLegacy(),
  },
  sessionsDeleteAll: async () => {
    await sessions.deleteAll()
    return { success: true }
  },

  // Documents: files read in Rust (docs.rs), chunking/ranking in tauriDocuments.ts
  docsList: async () => ({ docs: await documents.list() }),
  docsAdd: async opts => {
    const { embed, model } = ollamaEmbedder(opts.baseUrl, opts.embeddingModel)
    return documents.add(embed, model)
  },
  docsRemove: async id => {
    await documents.remove(id)
    return { docs: await documents.list() }
  },
  docsSetEnabled: async (id, enabled) => {
    await documents.setEnabled(id, Boolean(enabled))
    return { docs: await documents.list() }
  },
  docsReindex: async opts => {
    const { embed, model } = ollamaEmbedder(opts.baseUrl, opts.embeddingModel)
    if (!embed || !model) return { reindexed: 0, error: 'Embedding model not installed' }
    try {
      return { reindexed: await documents.reindex(embed, model) }
    } catch (err: any) {
      return { reindexed: 0, error: err?.message ?? String(err) }
    }
  },
  docsSearch: async opts => {
    if (!(await documents.hasEnabled())) return { chunks: [] }
    const { embed, model } = ollamaEmbedder(opts.baseUrl, opts.embeddingModel)
    return { chunks: await documents.search(String(opts.query ?? ''), embed, model, opts.k, opts.maxTokens) }
  },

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

  whisperLoad: async model => {
    await whisperProgress.whenListening()
    return invoke('whisper_load', { model })
  },
  // Transcription happens in the Rust capture pipeline (nativeAudio)
  whisperTranscribe: async () => ({ success: false, error: 'Transcription runs in the native audio pipeline' }),
  whisperStatus: () => invoke('whisper_status'),
  onWhisperProgress: cb => whisperProgress.subscribe(cb),

  // Speaker separation: the Rust pipeline embeds each system-audio phrase
  // once the model is loaded and sends it with the phrase (nativeAudio)
  embedLoad: () => invoke('speaker_load'),
  embedSpeaker: async () => ({ success: false, error: 'Speaker embeddings run in the native audio pipeline' }),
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

  onStreamChunk: cb => {
    chunkSubscribers.add(cb)
    return () => { chunkSubscribers.delete(cb) }
  },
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
  },
}

export function installTauriGhostAPI() {
  ;(window as any).ghostAPI = tauriGhostAPI
  installWindowDragging()
}
