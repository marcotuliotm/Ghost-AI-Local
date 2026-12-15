import '@testing-library/jest-dom'
import { vi } from 'vitest'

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

// Mock window.ghostAPI
const createMockGhostAPI = () => ({
  ollamaChat: vi.fn().mockResolvedValue({ success: true, message: { role: 'assistant', content: 'test response' } }),
  ollamaChatStream: vi.fn().mockResolvedValue({ success: true, content: 'test response', thinking: '' }),
  ollamaAbort: vi.fn().mockResolvedValue({ aborted: true }),
  llamaCppList: vi.fn().mockResolvedValue({ installed: [], downloads: [] }),
  llamaCppDownload: vi.fn().mockResolvedValue({ success: true, fileName: 'gemma-4-E4B-it.Q4_K_M.gguf' }),
  llamaCppCancel: vi.fn().mockResolvedValue({ canceled: true }),
  llamaCppDelete: vi.fn().mockResolvedValue({ success: true }),
  onLlamaCppProgress: vi.fn().mockReturnValue(() => {}),
  ollamaStatus: vi.fn().mockResolvedValue({ connected: true, models: [{ name: 'gemma4:latest', size: 1000000, digest: 'abc', modified_at: '2024-01-01' }] }),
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
  sessionsDelete: vi.fn().mockResolvedValue({ success: true }),
  sessionsDeleteAll: vi.fn().mockResolvedValue({ success: true }),
  docsList: vi.fn().mockResolvedValue({ docs: [] }),
  docsAdd: vi.fn().mockResolvedValue({ added: [], errors: [] }),
  docsRemove: vi.fn().mockResolvedValue({ docs: [] }),
  docsSetEnabled: vi.fn().mockResolvedValue({ docs: [] }),
  docsReindex: vi.fn().mockResolvedValue({ reindexed: 0 }),
  docsSearch: vi.fn().mockResolvedValue({ chunks: [] }),
  getScreenPermission: vi.fn().mockResolvedValue({ status: 'granted' }),
  openPrivacySettings: vi.fn().mockResolvedValue({ opened: true }),
  onToggleCompact: vi.fn().mockReturnValue(() => {}),
  shortcutsUpdate: vi.fn().mockResolvedValue({ failed: [] }),
  suspendShortcuts: vi.fn(),
  requestMicPermission: vi.fn().mockResolvedValue({ granted: true }),
  getMicStatus: vi.fn().mockResolvedValue({ status: 'granted' }),
  whisperLoad: vi.fn().mockResolvedValue({ status: 'ready' }),
  whisperTranscribe: vi.fn().mockResolvedValue({ success: true, text: 'transcribed text' }),
  whisperStatus: vi.fn().mockResolvedValue({ status: 'idle' }),
  embedLoad: vi.fn().mockResolvedValue({ status: 'ready' }),
  embedSpeaker: vi.fn().mockResolvedValue({ success: true, embedding: [0.1, 0.2, 0.3] }),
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
})

Object.defineProperty(window, 'ghostAPI', {
  value: createMockGhostAPI(),
  writable: true,
})

// Re-create mock before each test
beforeEach(() => {
  ;(window as any).ghostAPI = createMockGhostAPI()
})

// Mock MediaStream
class MockMediaStream {
  getTracks() { return [] }
  getAudioTracks() { return [] }
  getVideoTracks() { return [] }
  addTrack() {}
  removeTrack() {}
  clone() { return new MockMediaStream() }
}
;(globalThis as any).MediaStream = MockMediaStream

// Mock MediaDevices
Object.defineProperty(navigator, 'mediaDevices', {
  value: {
    getUserMedia: vi.fn().mockResolvedValue(new MockMediaStream()),
    getDisplayMedia: vi.fn().mockResolvedValue(new MockMediaStream()),
  },
  writable: true,
})

// Mock AudioContext
class MockAudioContext {
  sampleRate = 48000
  createAnalyser() {
    return {
      connect: vi.fn(),
      frequencyBinCount: 1024,
      getByteFrequencyData: vi.fn(),
      fftSize: 2048,
    }
  }
  createScriptProcessor() {
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null,
    }
  }
  createMediaStreamSource() {
    return { connect: vi.fn() }
  }
  createChannelMerger() {
    return { connect: vi.fn() }
  }
  close() {}
  get destination() {
    return {}
  }
}

;(globalThis as any).AudioContext = MockAudioContext
;(globalThis as any).webkitAudioContext = MockAudioContext
