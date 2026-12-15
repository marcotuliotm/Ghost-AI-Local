import '@testing-library/jest-dom'
import { vi } from 'vitest'
import type { NativeAudioEvent } from '../types'

// Mock crypto.randomUUID
Object.defineProperty(globalThis, 'crypto', {
  value: {
    randomUUID: () => 'test-uuid-' + Math.random().toString(36).slice(2, 9),
  },
})

// The app is macOS-first: shortcut labels render as "Cmd+Shift+..." in tests
Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })

// Mock scrollIntoView (not available in jsdom)
Element.prototype.scrollIntoView = vi.fn()

// Capture + Whisper + labels run in Rust; tests play its events with `emit`
// (see emitSegment in fixtures.ts)
function createMockNativeAudio() {
  const listeners = new Set<(e: NativeAudioEvent) => void>()
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    reset: vi.fn().mockResolvedValue(undefined),
    setSpeakers: vi.fn().mockResolvedValue(undefined),
    mergeSpeakers: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn((cb: (e: NativeAudioEvent) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    }),
    emit: (e: NativeAudioEvent) => listeners.forEach(cb => cb(e)),
  }
}

// Mock window.ghostAPI
const createMockGhostAPI = () => ({
  chat: vi.fn().mockResolvedValue({ success: true, message: { role: 'assistant', content: 'test response' } }),
  chatStream: vi.fn().mockResolvedValue({ success: true, content: 'test response', thinking: '' }),
  chatAbort: vi.fn().mockResolvedValue({ aborted: true }),
  llamaCppList: vi.fn().mockResolvedValue({ installed: [], downloads: [] }),
  llamaCppDownload: vi.fn().mockResolvedValue({ success: true, fileName: 'gemma-4-E4B-it.Q4_K_M.gguf' }),
  llamaCppCancel: vi.fn().mockResolvedValue({ canceled: true }),
  llamaCppDelete: vi.fn().mockResolvedValue({ success: true }),
  onLlamaCppProgress: vi.fn().mockReturnValue(() => {}),
  modelStatus: vi.fn().mockResolvedValue({ connected: true, models: [{ name: 'llama.cpp/gemma-4-E4B-it.Q4_K_M', size: 1000000, digest: 'abc', modified_at: '2024-01-01' }] }),
  captureScreenshot: vi.fn().mockResolvedValue(null),
  captureScreenshotCrop: vi.fn().mockResolvedValue(null),
  minimizeWindow: vi.fn(),
  closeWindow: vi.fn(),
  setIgnoreMouse: vi.fn(),
  moveWindow: vi.fn(),
  resizeWindow: vi.fn(),
  setOpacity: vi.fn(),
  setContentProtection: vi.fn(),
  setCompactMode: vi.fn(),
  sessionsStatus: vi.fn().mockResolvedValue({ encrypted: true }),
  sessionsSave: vi.fn().mockResolvedValue({ success: true }),
  sessionsSearch: vi.fn().mockResolvedValue({ sessions: [] }),
  sessionsGet: vi.fn().mockResolvedValue({ session: null }),
  sessionsMarkdown: vi.fn().mockResolvedValue('# Session\n'),
  // Rust renders replies (markdown.rs); here: the text, escaped, as one paragraph
  markdownRender: vi.fn(async (text: string) =>
    `<p>${String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`),
  sessionsDelete: vi.fn().mockResolvedValue({ success: true }),
  sessionsDeleteAll: vi.fn().mockResolvedValue({ success: true }),
  docsList: vi.fn().mockResolvedValue({ docs: [] }),
  docsAdd: vi.fn().mockResolvedValue({ added: [], errors: [] }),
  docsRemove: vi.fn().mockResolvedValue({ docs: [] }),
  docsSetEnabled: vi.fn().mockResolvedValue({ docs: [] }),
  docsSearch: vi.fn().mockResolvedValue({ chunks: [] }),
  getScreenPermission: vi.fn().mockResolvedValue({ status: 'granted' }),
  openPrivacySettings: vi.fn().mockResolvedValue({ opened: true }),
  onToggleCompact: vi.fn().mockReturnValue(() => {}),
  shortcutsUpdate: vi.fn().mockResolvedValue({ failed: [] }),
  suspendShortcuts: vi.fn(),
  requestMicPermission: vi.fn().mockResolvedValue({ granted: true }),
  getMicStatus: vi.fn().mockResolvedValue({ status: 'granted' }),
  whisperLoad: vi.fn().mockResolvedValue({ status: 'ready' }),
  whisperStatus: vi.fn().mockResolvedValue({ status: 'idle' }),
  embedLoad: vi.fn().mockResolvedValue({ status: 'ready' }),
  embedStatus: vi.fn().mockResolvedValue({ status: 'idle' }),
  saveConversation: vi.fn().mockResolvedValue({ success: true, path: '/test/path.txt' }),
  settingsLoad: vi.fn().mockResolvedValue({ settings: null }),
  settingsSave: vi.fn().mockResolvedValue({ success: true }),
  copyText: vi.fn().mockResolvedValue(true),
  onWhisperProgress: vi.fn().mockReturnValue(() => {}),
  onEmbedProgress: vi.fn().mockReturnValue(() => {}),
  onStreamChunk: vi.fn().mockReturnValue(() => {}),
  onScreenshotCaptured: vi.fn().mockReturnValue(() => {}),
  onFocusInput: vi.fn().mockReturnValue(() => {}),
  onOpenSettings: vi.fn().mockReturnValue(() => {}),
  onOverlayVisibility: vi.fn().mockReturnValue(() => {}),
  nativeAudio: createMockNativeAudio(),
})

Object.defineProperty(window, 'ghostAPI', {
  value: createMockGhostAPI(),
  writable: true,
})

// Re-create mock before each test
beforeEach(() => {
  ;(window as any).ghostAPI = createMockGhostAPI()
})
