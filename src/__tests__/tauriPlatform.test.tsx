import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Tauri runtime isn't there in jsdom: commands and events are mocked
const invoke = vi.fn()
const listeners = new Map<string, (e: { payload: unknown }) => void>()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
    listeners.set(event, cb)
    return () => listeners.delete(event)
  }),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', startDragging: vi.fn() }) }))

const { tauriGhostAPI } = await import('../platform/tauri')
const { CropOverlay, normalizeSelection } = await import('../platform/CropOverlay')
const { DEFAULT_SHORTCUTS } = await import('../lib/shortcuts')

describe('Tauri ghostAPI: desktop features', () => {
  beforeEach(() => {
    invoke.mockReset()
    listeners.clear()
  })

  it('registers valid shortcuts with tray labels and reports invalid ones as failed', async () => {
    invoke.mockResolvedValue({ failed: ['screenshot'] })
    const res = await tauriGhostAPI.shortcutsUpdate({ ...DEFAULT_SHORTCUTS, focusInput: 'A' })
    const [cmd, args] = invoke.mock.calls[0]
    expect(cmd).toBe('shortcuts_update')
    expect(args.shortcuts.toggleOverlay).toBe('CommandOrControl+Shift+G')
    expect(args.shortcuts.focusInput).toBeUndefined()
    expect(args.labels.toggleOverlay).toMatch(/^(Cmd|Ctrl)\+Shift\+G$/)
    expect(res.failed.sort()).toEqual(['focusInput', 'screenshot'])
  })

  it('sends screenshots to the built-in engine with the message', async () => {
    invoke.mockResolvedValue({ success: true, content: 'A chart' })
    const res = await tauriGhostAPI.chat({
      model: 'llama.cpp/gemma-4-E2B-it.Q4_K_M',
      baseUrl: 'http://localhost:11434',
      messages: [{ role: 'user', content: 'What is this?', images: ['AAAA'] }, { role: 'assistant', content: 'Hi' }],
    })
    expect(res).toEqual({ success: true, message: { role: 'assistant', content: 'A chart' } })
    const [cmd, args] = invoke.mock.calls[0]
    expect(cmd).toBe('builtin_chat')
    expect(args.fileName).toBe('gemma-4-E2B-it.Q4_K_M.gguf')
    expect(args.messages).toEqual([{ role: 'user', content: 'What is this?', images: ['AAAA'] }, { role: 'assistant', content: 'Hi' }])
  })

  it('streams chat from the built-in engine only and refuses other model names', async () => {
    invoke.mockResolvedValue({ success: true, content: 'Hi' })
    const res = await tauriGhostAPI.chatStream({ requestId: 'r1', model: 'llama.cpp/gemma-4-E4B-it.Q4_K_M', messages: [{ role: 'user', content: 'Hello' }], options: { num_ctx: 8192 } })
    expect(res.success).toBe(true)
    expect(invoke).toHaveBeenCalledWith('builtin_chat', expect.objectContaining({ requestId: 'r1', fileName: 'gemma-4-E4B-it.Q4_K_M.gguf', numCtx: 8192, stream: true }))

    invoke.mockClear()
    const refused = await tauriGhostAPI.chatStream({ requestId: 'r2', model: 'qwen3.5:latest', messages: [] })
    expect(refused).toEqual({ success: false, error: 'Unknown built-in model' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('lists only the downloaded built-in models', async () => {
    invoke.mockResolvedValue({ installed: [{ fileName: 'gemma-4-E2B-it.Q4_K_M.gguf', size: 5, modifiedAt: '' }], downloads: [] })
    const status = await tauriGhostAPI.modelStatus()
    expect(status.connected).toBe(true)
    expect(status.models.map(m => m.name)).toEqual(['llama.cpp/gemma-4-E2B-it.Q4_K_M'])
    invoke.mockResolvedValue({ installed: [], downloads: [] })
    expect(await tauriGhostAPI.modelStatus()).toEqual({ connected: false, models: [] })
  })

  it('renders replies in Rust', async () => {
    invoke.mockResolvedValue('<p>x</p>')
    expect(await tauriGhostAPI.markdownRender('x')).toBe('<p>x</p>')
    expect(invoke).toHaveBeenCalledWith('markdown_render', { text: 'x' })
  })

  it('leaves documents to Rust', async () => {
    invoke.mockResolvedValue({ chunks: [] })
    await tauriGhostAPI.docsSearch({ query: 'rust', k: 4, maxTokens: 900 })
    expect(invoke).toHaveBeenCalledWith('docs_search', { query: 'rust', k: 4, maxTokens: 900 })
    await tauriGhostAPI.docsAdd()
    expect(invoke).toHaveBeenLastCalledWith('docs_add')
    await tauriGhostAPI.docsSetEnabled('d1', false)
    expect(invoke).toHaveBeenLastCalledWith('docs_set_enabled', { id: 'd1', enabled: false })
  })

  it('maps window calls to Rust commands', () => {
    invoke.mockResolvedValue(undefined)
    tauriGhostAPI.setOpacity(0.7)
    tauriGhostAPI.setCompactMode(true)
    tauriGhostAPI.moveWindow(10, 20)
    tauriGhostAPI.suspendShortcuts(true)
    expect(invoke).toHaveBeenCalledWith('set_opacity', { opacity: 0.7 })
    expect(invoke).toHaveBeenCalledWith('set_compact_mode', { enabled: true })
    expect(invoke).toHaveBeenCalledWith('window_action', { action: { action: 'move', x: 10, y: 20 } })
    expect(invoke).toHaveBeenCalledWith('shortcuts_suspend', { suspend: true })
  })

  it('leaves session history to Rust and survives its errors', async () => {
    invoke.mockResolvedValueOnce({ success: true })
    expect(await tauriGhostAPI.sessionsSave({ id: 'x' } as any)).toEqual({ success: true })
    expect(invoke).toHaveBeenLastCalledWith('sessions_save', { session: { id: 'x' } })
    invoke.mockResolvedValueOnce({ sessions: [] })
    await tauriGhostAPI.sessionsSearch('reunião')
    expect(invoke).toHaveBeenLastCalledWith('sessions_search', { query: 'reunião' })
    invoke.mockRejectedValueOnce(new Error('boom'))
    expect(await tauriGhostAPI.sessionsSave({ id: 'x' } as any)).toEqual({ success: false, error: 'boom' })
    invoke.mockRejectedValueOnce(new Error('no keychain'))
    expect(await tauriGhostAPI.sessionsStatus()).toEqual({ encrypted: false })
    invoke.mockRejectedValueOnce(new Error('x'))
    expect(await tauriGhostAPI.sessionsLegacy!.count()).toBe(0)
  })

  it('captures screenshots and asks for permissions in the app process', async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === 'screenshot_capture' ? 'data:image/png;base64,AA' : { status: 'granted' }))
    expect(await tauriGhostAPI.captureScreenshot()).toBe('data:image/png;base64,AA')
    expect(await tauriGhostAPI.getScreenPermission()).toEqual({ status: 'granted' })
    expect(invoke).toHaveBeenCalledWith('permission_status', { kind: 'screen' })
  })

  it('loads the speaker model in the app process and forwards its progress', async () => {
    invoke.mockResolvedValue({ status: 'ready' })
    expect(await tauriGhostAPI.embedLoad()).toEqual({ status: 'ready' })
    expect(invoke).toHaveBeenCalledWith('speaker_load', { allowDownload: false })
    await tauriGhostAPI.embedStatus()
    expect(invoke).toHaveBeenCalledWith('speaker_status')

    const progress = vi.fn()
    tauriGhostAPI.onEmbedProgress(progress)
    await waitFor(() => expect(listeners.has('embed-progress')).toBe(true))
    listeners.get('embed-progress')!({ payload: { status: 'download', message: 'Downloading speaker model… 40%', progress: 40 } })
    expect(progress).toHaveBeenCalledWith({ status: 'download', message: 'Downloading speaker model… 40%', progress: 40 })
  })

  it('delivers shortcut and tray events to subscribers', async () => {
    const onShot = vi.fn()
    const onVisible = vi.fn()
    tauriGhostAPI.onScreenshotCaptured(onShot)
    tauriGhostAPI.onOverlayVisibility(onVisible)
    await waitFor(() => expect(listeners.has('screenshot-captured') && listeners.has('overlay-visibility')).toBe(true))
    listeners.get('screenshot-captured')!({ payload: 'data:image/png;base64,BB' })
    listeners.get('overlay-visibility')!({ payload: false })
    expect(onShot).toHaveBeenCalledWith('data:image/png;base64,BB')
    expect(onVisible).toHaveBeenCalledWith(false)
  })
})

describe('CropOverlay', () => {
  beforeEach(() => invoke.mockReset())

  it('normalizes a selection dragged in any direction', () => {
    expect(normalizeSelection(100, 80, 40, 20)).toEqual({ x: 40, y: 20, width: 60, height: 60 })
  })

  it('sends the dragged region with the page size', async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === 'crop_preview' ? 'data:image/jpeg;base64,AA' : undefined))
    render(<CropOverlay />)
    await waitFor(() => expect(document.querySelector('img')).not.toBeNull())
    const overlay = screen.getByTestId('crop-overlay')
    fireEvent.mouseDown(overlay, { clientX: 10, clientY: 20 })
    fireEvent.mouseMove(overlay, { clientX: 110, clientY: 70 })
    expect(screen.getByText('100x50')).toBeInTheDocument()
    fireEvent.mouseUp(overlay, { clientX: 110, clientY: 70 })
    expect(invoke).toHaveBeenCalledWith('crop_finish', {
      selection: { x: 10, y: 20, width: 100, height: 50 }, viewWidth: window.innerWidth, viewHeight: window.innerHeight,
    })
  })

  it('ignores a stray click and cancels on Esc', async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === 'crop_preview' ? 'data:image/jpeg;base64,AA' : undefined))
    render(<CropOverlay />)
    const overlay = screen.getByTestId('crop-overlay')
    fireEvent.mouseDown(overlay, { clientX: 10, clientY: 10 })
    fireEvent.mouseUp(overlay, { clientX: 12, clientY: 11 })
    expect(invoke).not.toHaveBeenCalledWith('crop_finish', expect.anything())
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(invoke).toHaveBeenCalledWith('crop_finish', { selection: null, viewWidth: window.innerWidth, viewHeight: window.innerHeight })
  })
})
