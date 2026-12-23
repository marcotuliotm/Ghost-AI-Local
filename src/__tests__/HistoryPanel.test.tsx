import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { HistoryPanel } from '../components/HistoryPanel'
import { makeSettings } from './fixtures'
import { CONFIRM_TIMEOUT_MS } from '../hooks/useConfirmClick'
import type { Session, SessionSummary } from '../lib/sessions'

const ID = '0b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b'
const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  id: ID, startedAt: Date.UTC(2026, 9, 20, 15), updatedAt: 0, title: 'Budget call', model: 'qwen3.5:latest', preset: 'General',
  messageCount: 2, hasTranscript: true, hasNotes: true, ...over,
})
const session: Session = {
  id: ID, startedAt: Date.UTC(2026, 9, 20, 15), updatedAt: 0, title: 'Budget call', model: 'qwen3.5:latest', preset: 'General',
  transcript: 'Maria: the deadline is Friday',
  messages: [
    { role: 'user', content: 'What should I say?', timestamp: 1 },
    { role: 'assistant', content: '## Summary\nDeadline Friday.', timestamp: 2, kind: 'notes' },
  ],
}

const setup = (settings = makeSettings({ saveSessions: true })) => {
  const updateSettings = vi.fn()
  render(<HistoryPanel settings={settings} updateSettings={updateSettings} onBack={vi.fn()} />)
  return { updateSettings }
}

describe('HistoryPanel', () => {
  it('should explain that saving is off by default and turn it on', async () => {
    const { updateSettings } = setup(makeSettings())
    expect(screen.getByText(/Saving is off/)).toBeInTheDocument()
    expect(await screen.findByText('No saved sessions.')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Save sessions'))
    expect(updateSettings).toHaveBeenCalledWith({ saveSessions: true })
  })

  it('should list sessions and search them', async () => {
    window.ghostAPI.sessionsSearch = vi.fn()
      .mockResolvedValueOnce({ sessions: [summary()] })
      .mockResolvedValue({ sessions: [summary({ snippet: '…the deadline is Friday' })] })
    setup()
    expect(await screen.findByText('Budget call')).toBeInTheDocument()
    expect(screen.getByText(/2 messages · transcript · notes/)).toBeInTheDocument()
    expect(screen.queryByText(/Saving is off/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Search sessions'), { target: { value: 'deadline' } })
    expect(await screen.findByText('…the deadline is Friday')).toBeInTheDocument()
    expect(window.ghostAPI.sessionsSearch).toHaveBeenLastCalledWith('deadline')
  })

  it('should open a session with its transcript, chat and notes, export and delete it', async () => {
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValueOnce({ sessions: [summary()] }).mockResolvedValue({ sessions: [] })
    window.ghostAPI.sessionsGet = vi.fn().mockResolvedValue({ session })
    window.ghostAPI.saveConversation = vi.fn().mockResolvedValue({ success: true })
    window.ghostAPI.sessionsMarkdown = vi.fn().mockResolvedValue('# Budget call\n\n## Transcript\n\nMaria: hi\n')
    setup()
    fireEvent.click(await screen.findByText('Budget call'))
    expect(await screen.findByText('What should I say?')).toBeInTheDocument()
    expect(screen.getByText('Maria: the deadline is Friday')).toBeInTheDocument()
    expect(screen.getByText('Save .md')).toBeInTheDocument() // the notes reply

    fireEvent.click(screen.getByText('Export .md'))
    await waitFor(() => expect(window.ghostAPI.saveConversation).toHaveBeenCalled())
    const payload = vi.mocked(window.ghostAPI.saveConversation).mock.calls[0][0]
    expect(payload.format).toBe('md')
    expect(payload.title).toBe('Export session')
    expect(window.ghostAPI.sessionsMarkdown).toHaveBeenCalledWith(ID)
    expect(payload.content).toContain('## Transcript')

    fireEvent.click(screen.getByText('Delete'))
    expect(window.ghostAPI.sessionsDelete).not.toHaveBeenCalled() // a stray click deletes nothing
    fireEvent.click(screen.getByText('Click again to delete'))
    await waitFor(() => expect(window.ghostAPI.sessionsDelete).toHaveBeenCalledWith(ID))
    expect(await screen.findByText('No saved sessions.')).toBeInTheDocument()
  })

  it('should ask for a second click before deleting everything', async () => {
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary()] })
    setup()
    fireEvent.click(await screen.findByText('Delete all sessions'))
    expect(window.ghostAPI.sessionsDeleteAll).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Click again to delete all'))
    await waitFor(() => expect(window.ghostAPI.sessionsDeleteAll).toHaveBeenCalled())
  })

  it('should say so and keep the session open when it could not be deleted', async () => {
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary()] })
    window.ghostAPI.sessionsGet = vi.fn().mockResolvedValue({ session })
    window.ghostAPI.sessionsDelete = vi.fn()
      .mockResolvedValueOnce({ success: false, error: 'Permission denied' })
      .mockResolvedValue({ success: true })
    setup()
    fireEvent.click(await screen.findByText('Budget call'))
    fireEvent.click(await screen.findByText('Delete'))
    fireEvent.click(screen.getByText('Click again to delete'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete this session: Permission denied")
    expect(screen.getByTestId('history-session')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Delete')) // trying again works and clears the error
    fireEvent.click(screen.getByText('Click again to delete'))
    await waitFor(() => expect(screen.queryByTestId('history-session')).not.toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['reports a failure', () => Promise.resolve({ success: false, error: '1 session file(s) could not be deleted' })],
    ['rejects', () => Promise.reject('1 session file(s) could not be deleted')],
  ])('should show an error when Delete all %s', async (_, call) => {
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary()] })
    window.ghostAPI.sessionsDeleteAll = vi.fn(call)
    setup()
    fireEvent.click(await screen.findByText('Delete all sessions'))
    fireEvent.click(screen.getByText('Click again to delete all'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete every session: 1 session file(s)")
    expect(screen.getByText('Budget call')).toBeInTheDocument()
  })

  it('should disarm a session Delete when it loses focus or after a few seconds', async () => {
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary()] })
    window.ghostAPI.sessionsGet = vi.fn().mockResolvedValue({ session })
    setup()
    fireEvent.click(await screen.findByText('Budget call'))
    fireEvent.click(await screen.findByText('Delete'))
    fireEvent.blur(screen.getByText('Click again to delete'))
    expect(screen.getByText('Delete')).toBeInTheDocument()

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByText('Delete'))
      expect(screen.getByText('Click again to delete')).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS) })
      expect(screen.getByText('Delete')).toBeInTheDocument()
      fireEvent.click(screen.getByText('Delete')) // arms again, doesn't delete
    } finally {
      vi.useRealTimers()
    }
    expect(window.ghostAPI.sessionsDelete).not.toHaveBeenCalled()
  })
})

describe('HistoryPanel encryption', () => {
  it('should warn when sessions cannot be encrypted (and so are not saved)', async () => {
    window.ghostAPI.sessionsStatus = vi.fn().mockResolvedValue({ encrypted: false })
    setup()
    expect(await screen.findByRole('alert')).toHaveTextContent('Encryption is not available')
  })
})

describe('HistoryPanel turning saving on', () => {
  it('should list the conversation saved right after saving is turned on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValueOnce({ sessions: [] }).mockResolvedValue({ sessions: [summary()] })
      const { rerender } = render(<HistoryPanel settings={makeSettings()} updateSettings={vi.fn()} onBack={vi.fn()} />)
      expect(await screen.findByText('No saved sessions.')).toBeInTheDocument()
      rerender(<HistoryPanel settings={makeSettings({ saveSessions: true })} updateSettings={vi.fn()} onBack={vi.fn()} />)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await screen.findByText('Budget call')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('HistoryPanel importing the Electron version\'s sessions (Tauri)', () => {
  it('should offer the import when there are sessions and report the result', async () => {
    const count = vi.fn().mockResolvedValueOnce(3).mockResolvedValue(0)
    const importSessions = vi.fn().mockResolvedValue({ imported: 2, failed: 1, keyFound: false })
    window.ghostAPI.sessionsLegacy = { count, import: importSessions }
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [] })
    setup()
    expect(await screen.findByText(/3 sessions saved by the Electron version/)).toBeInTheDocument()
    window.ghostAPI.sessionsSearch = vi.fn().mockResolvedValue({ sessions: [summary()] })
    fireEvent.click(screen.getByText('Import'))
    expect(await screen.findByText(/Imported 2 sessions\. 1 couldn't be read: the Electron version's key wasn't found/)).toBeInTheDocument()
    expect(await screen.findByText('Budget call')).toBeInTheDocument()
    expect(screen.queryByTestId('legacy-import')).not.toBeInTheDocument()
  })

  it('should show nothing in the Electron app (no sessionsLegacy)', async () => {
    delete window.ghostAPI.sessionsLegacy
    setup()
    expect(await screen.findByText('No saved sessions.')).toBeInTheDocument()
    expect(screen.queryByTestId('legacy-import')).not.toBeInTheDocument()
  })
})
