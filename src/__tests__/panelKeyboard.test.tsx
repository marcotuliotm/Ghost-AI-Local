import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { ChatInput } from '../components/ChatInput'
import { HelpPanel } from '../components/HelpPanel'
import { HistoryPanel } from '../components/HistoryPanel'
import { makeSettings } from './fixtures'

const MODEL = { name: 'llama.cpp/gemma-4-E4B-it.Q4_K_M', size: 1, modified_at: '' }
const overlayHidden = () => screen.getByTestId('chat-scroll').closest('.hidden') !== null
const last = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]
const escape = (init = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', ...init })

describe('keyboard with a panel open', () => {
  beforeEach(() => {
    window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
    window.ghostAPI.modelStatus = vi.fn().mockResolvedValue({ connected: true, models: [MODEL] })
  })
  const openPanel = async (title: string | RegExp) => {
    render(<App />)
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled())
    await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
    fireEvent.click(screen.getByLabelText(title))
    await act(async () => {})
    expect(overlayHidden()).toBe(true)
  }
  const PANELS = ['Help - Shortcuts & buttons', 'Session history', 'Documents']

  it.each(PANELS)('Esc goes back to the chat from %s', async title => {
    await openPanel(title)
    escape()
    expect(overlayHidden()).toBe(false)
  })

  it.each([...PANELS, /^Compact mode/])('the focus shortcut shows the chat and focuses the field from %s', async title => {
    await openPanel(title)
    act(() => last(window.ghostAPI.onFocusInput)())
    expect(overlayHidden()).toBe(false)
    expect(screen.getByLabelText('Message')).toHaveFocus()
  })

  it('the screenshot shortcut shows the chat, where the reply appears', async () => {
    await openPanel('Documents')
    await act(async () => { last(window.ghostAPI.onScreenshotCaptured)('data:image/png;base64,AA') })
    expect(overlayHidden()).toBe(false)
    expect(screen.getByText(/Analyze this screenshot/)).toBeInTheDocument()
  })

  it('the shortcuts leave Settings open (it may hold unsaved edits)', async () => {
    await openPanel('Settings')
    act(() => last(window.ghostAPI.onFocusInput)())
    expect(overlayHidden()).toBe(true)
  })

  it('the screenshot shortcut leaves the compact card open', async () => {
    await openPanel(/^Compact mode/)
    await act(async () => { last(window.ghostAPI.onScreenshotCaptured)('data:image/png;base64,AA') })
    expect(screen.getByTestId('compact-view')).toBeInTheDocument()
  })
})

describe('useEscape', () => {
  it('does not stop the reply streaming in the hidden chat, even when held', () => {
    const onStop = vi.fn()
    const onBack = vi.fn()
    const chat = <ChatInput onSend={vi.fn()} onStop={onStop} isStreaming isConnected />
    const { rerender } = render(<>{chat}<HelpPanel onBack={onBack} /></>)
    escape()
    escape({ repeat: true })
    expect(onBack).toHaveBeenCalledTimes(1)
    rerender(chat)
    escape({ repeat: true })
    expect(onStop).not.toHaveBeenCalled()
    escape()
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('goes back one step at a time in History', async () => {
    const summary = { id: 's1', title: 'Budget call', startedAt: 1, updatedAt: 1, messageCount: 0, hasTranscript: true, hasNotes: false }
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary] })
    window.ghostAPI.sessionsGet = vi.fn().mockResolvedValue({
      session: { ...summary, model: '', preset: '', transcript: 'You: hi', messages: [] },
    })
    const onBack = vi.fn()
    render(<HistoryPanel settings={makeSettings()} updateSettings={vi.fn()} onBack={onBack} />)
    const search = screen.getByLabelText('Search sessions')
    fireEvent.change(search, { target: { value: 'budget' } })
    fireEvent.click(await screen.findByText('Budget call'))
    await screen.findByTestId('history-session')

    escape()
    expect(screen.queryByTestId('history-session')).toBeNull()
    expect(screen.getByLabelText('Search sessions')).toHaveValue('budget')
    escape()
    expect(screen.getByLabelText('Search sessions')).toHaveValue('')
    expect(onBack).not.toHaveBeenCalled()
    escape()
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})
