import { useCallback, useEffect, useState } from 'react'
import type { ChatMessage, Settings } from '../types'
import { MessageBubble } from './MessageBubble'
import type { Session, SessionSummary } from '../lib/sessions'
import { notesDocument } from '../lib/notes'
import { fileStamp } from '../lib/filename'
import { SESSION_SAVE_DELAY_MS } from '../hooks/useSessionHistory'
import { useConfirmClick } from '../hooks/useConfirmClick'
import { useEscape } from '../hooks/useEscape'

interface HistoryPanelProps {
  settings: Settings
  updateSettings: (patch: Partial<Settings>) => void
  onBack: () => void
}

const SEARCH_DELAY_MS = 200

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function summaryLine(s: SessionSummary): string {
  return [
    s.messageCount > 0 && `${s.messageCount} message${s.messageCount === 1 ? '' : 's'}`,
    s.hasTranscript && 'transcript',
    s.hasNotes && 'notes',
  ].filter(Boolean).join(' · ')
}

function BackButton({ onClick, title }: { onClick: () => void; title: string }) {
  return (
    <button onClick={onClick} className="p-1 rounded hover:bg-ghost-fill-strong transition-colors no-drag" title={`${title} (Esc)`} aria-label={title}>
      <svg className="w-4 h-4 text-ghost-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  )
}

/**
 * Saved sessions (transcript, chat and meeting notes), searchable by text.
 * Saving is opt-in (off by default); files stay in userData/sessions.
 */
export function HistoryPanel({ settings, updateSettings, onBack }: HistoryPanelProps) {
  const [query, setQuery] = useState('')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [open, setOpen] = useState<Session | null>(null)
  // Deleting one session or all of them can't be undone: second click confirms
  const { isArmed, confirm, cancel } = useConfirmClick()
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [encrypted, setEncrypted] = useState<boolean | null>(null)
  // Tauri: sessions the Electron version saved, waiting to be imported
  const legacy = window.ghostAPI.sessionsLegacy
  const [legacyCount, setLegacyCount] = useState(0)
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<{ text: string; error: boolean } | null>(null)

  useEffect(() => {
    legacy?.count().then(setLegacyCount).catch(() => setLegacyCount(0))
  }, [legacy])

  useEffect(() => {
    window.ghostAPI.sessionsStatus().then(s => setEncrypted(s.encrypted)).catch(() => setEncrypted(null))
  }, [])

  const refresh = useCallback(async (q: string) => {
    try {
      setSessions((await window.ghostAPI.sessionsSearch(q)).sessions)
    } catch { /* keep the current list */ }
    setLoaded(true)
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => refresh(query), query ? SEARCH_DELAY_MS : 0)
    return () => clearTimeout(timer)
  }, [query, refresh])

  // Turning saving on saves the conversation on screen: list it once written
  // (only on that change, not on every query)
  useEffect(() => {
    if (!settings.saveSessions) return
    const timer = setTimeout(() => refresh(query), SESSION_SAVE_DELAY_MS + 500)
    return () => clearTimeout(timer)
  }, [settings.saveSessions])

  const openSession = async (id: string) => {
    const { session } = await window.ghostAPI.sessionsGet(id)
    if (session) setOpen(session)
  }

  const closeSession = () => {
    cancel()
    setDeleteError(null)
    setOpen(null)
  }

  // Esc goes back one step: session → list → (search cleared) → chat
  useEscape(() => {
    if (open) closeSession()
    else if (query) setQuery('')
    else onBack()
  })

  // A file that couldn't be deleted is still on this machine: say so
  const runDelete = async (what: string, call: () => Promise<{ success: boolean; error?: string }>) => {
    setDeleteError(null)
    let failure: string | null = null
    try {
      const res = await call()
      if (!res.success) failure = res.error || 'unknown error'
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
    }
    if (failure !== null) setDeleteError(`Couldn't delete ${what}: ${failure}`)
    await refresh(query)
    return failure === null
  }

  const deleteSession = async (id: string) => {
    if (await runDelete('this session', () => window.ghostAPI.sessionsDelete(id))) setOpen(null)
  }

  const deleteAll = () => confirm('all', async () => {
    await runDelete('every session', () => window.ghostAPI.sessionsDeleteAll())
  })

  const importLegacy = async () => {
    if (!legacy) return
    setImporting(true)
    setImportResult(null)
    try {
      const { imported, failed, keyFound, error } = await legacy.import()
      const parts = [
        `Imported ${imported} session${imported === 1 ? '' : 's'}.`,
        failed > 0 && (keyFound === false
          ? `${failed} couldn't be read: the Electron version's key wasn't found in the Keychain (or access was denied).`
          : `${failed} couldn't be decrypted with the Electron version's key.`),
        error,
      ].filter(Boolean)
      setImportResult({ text: parts.join(' '), error: Boolean(error) || (failed > 0 && imported === 0) })
    } catch (e: any) {
      setImportResult({ text: e?.message || String(e), error: true })
    }
    setImporting(false)
    setLegacyCount(await legacy.count().catch(() => 0))
    await refresh(query)
  }

  const exportSession = async (s: Session) => {
    const { date, time } = fileStamp(new Date(s.startedAt))
    const content = await window.ghostAPI.sessionsMarkdown(s.id)
    if (content === null) return
    await window.ghostAPI.saveConversation({ content, suggestedName: `session_${date}_${time}.md`, format: 'md', title: 'Export session' })
  }

  const saveNotes = (s: Session, timestamp: number) => async (markdown: string) => {
    const { date, time } = fileStamp(new Date(timestamp))
    await window.ghostAPI.saveConversation({
      content: notesDocument(markdown, { date: new Date(timestamp), model: s.model, preset: s.preset }),
      suggestedName: `meeting_notes_${date}_${time}.md`,
      format: 'md',
    })
  }

  if (open) {
    const bubbles: ChatMessage[] = open.messages.map((m, i) => ({
      id: `${open.id}-${i}`,
      role: m.role,
      content: m.hadScreenshot ? `${m.content}\n\n_(screenshot not kept in history)_` : m.content,
      timestamp: m.timestamp,
      kind: m.kind,
      sources: m.sources,
      stopped: m.stopped,
      notice: m.notice,
    }))
    return (
      <div className="w-full h-full flex flex-col glass overflow-hidden animate-fade-in" data-testid="history-session">
        <div className="toolbar">
          <div className="flex items-center gap-2 min-w-0">
            <BackButton onClick={closeSession} title="Back to history" />
            <span className="text-body font-semibold text-ghost-text truncate" title={open.title}>{open.title}</span>
          </div>
          <div className="flex items-center gap-1 no-drag flex-shrink-0">
            <button
              onClick={() => exportSession(open)}
              className="px-2 py-0.5 rounded-full text-callout bg-ghost-fill text-ghost-text hover:bg-ghost-fill-strong transition-colors"
            >
              Export .md
            </button>
            <button
              onClick={() => confirm(`session:${open.id}`, () => deleteSession(open.id))}
              onBlur={cancel}
              title="Delete this session from history (can't be undone)"
              className={`px-2 py-0.5 rounded-full text-callout transition-colors ${isArmed(`session:${open.id}`) ? 'bg-ghost-error/15 text-ghost-error-text ring-1 ring-ghost-error' : 'bg-ghost-fill text-ghost-error-text hover:bg-ghost-fill-strong'}`}
            >
              {isArmed(`session:${open.id}`) ? 'Click again to delete' : 'Delete'}
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2 no-drag">
          {deleteError && <p className="text-callout text-ghost-error-text leading-relaxed" role="alert">{deleteError}</p>}
          <p className="text-subhead text-ghost-text-muted">
            {formatDate(open.startedAt)}{open.model && ` · ${open.model}`}{open.preset && ` · ${open.preset}`}
          </p>
          {open.transcript.trim() && (
            <details className="bg-ghost-fill rounded-lg px-2 py-1.5" open={open.messages.length === 0}>
              <summary className="text-callout text-ghost-text-muted cursor-pointer select-none">Transcript</summary>
              <pre className="mt-1 text-callout text-ghost-text whitespace-pre-wrap font-sans select-text max-h-64 overflow-y-auto">{open.transcript.trim()}</pre>
            </details>
          )}
          {bubbles.map(m => (
            <MessageBubble key={m.id} message={m} onSaveNotes={saveNotes(open, m.timestamp)} />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="w-full h-full flex flex-col glass overflow-hidden animate-fade-in">
      <div className="toolbar">
        <div className="flex items-center gap-2">
          <BackButton onClick={onBack} title="Back" />
          <span className="text-body font-semibold text-ghost-text">History</span>
        </div>
        <label className="flex items-center gap-1.5 text-callout text-ghost-text cursor-pointer no-drag">
          <input
            type="checkbox"
            checked={settings.saveSessions}
            onChange={e => updateSettings({ saveSessions: e.target.checked })}
            className="accent-ghost-accent"
          />
          Save sessions
        </label>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 no-drag">
        {deleteError && <p className="text-callout text-ghost-error-text leading-relaxed" role="alert">{deleteError}</p>}
        {encrypted === false && (
          <p className="text-callout text-ghost-error-text leading-relaxed" role="alert">
            Encryption is not available on this system, so sessions are not saved.
          </p>
        )}

        {!settings.saveSessions && (
          <p className="text-callout text-ghost-warning-text leading-relaxed">
            Saving is off: nothing from your conversations is kept after you clear them or quit. Turn on "Save sessions" to keep the transcript, chat and meeting notes of each session on this machine, encrypted.
          </p>
        )}

        {legacy && legacyCount > 0 && (
          <div className="bg-ghost-fill rounded-lg px-2 py-1.5 flex items-center gap-2" data-testid="legacy-import">
            <span className="flex-1 text-callout text-ghost-text">
              {legacyCount} session{legacyCount === 1 ? '' : 's'} saved by the Electron version of Ghost AI.
            </span>
            <button
              onClick={importLegacy}
              disabled={importing}
              title="macOS may ask once to allow access to the Electron version's key in the Keychain"
              className="px-2 py-0.5 rounded-full text-callout bg-ghost-accent/20 text-ghost-accent hover:bg-ghost-accent/30 disabled:opacity-50 transition-colors"
            >
              {importing ? 'Importing…' : 'Import'}
            </button>
          </div>
        )}
        {importResult && (
          <p className={`text-callout leading-relaxed ${importResult.error ? 'text-ghost-error-text' : 'text-ghost-text-muted'}`} role="status">
            {importResult.text}
          </p>
        )}

        <input
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search sessions..."
          aria-label="Search sessions"
          className="w-full bg-ghost-fill border border-ghost-border rounded-lg px-2 py-1 text-body text-ghost-text placeholder:text-ghost-text-muted focus:outline-none focus:border-ghost-accent"
        />

        {loaded && sessions.length === 0 ? (
          <p className="text-callout text-ghost-text-tertiary italic">
            {query ? 'No sessions match.' : 'No saved sessions.'}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {sessions.map(s => (
              <li key={s.id}>
                <button
                  onClick={() => openSession(s.id)}
                  className="w-full text-left bg-ghost-fill hover:bg-ghost-fill-strong rounded-lg px-2 py-1.5 transition-colors"
                >
                  <div className="text-body text-ghost-text truncate" title={s.title}>{s.title}</div>
                  <div className="text-subhead text-ghost-text-muted">
                    {formatDate(s.startedAt)}{summaryLine(s) && ` · ${summaryLine(s)}`}
                  </div>
                  {s.snippet && <div className="mt-0.5 text-subhead text-ghost-text-muted opacity-80 line-clamp-2">{s.snippet}</div>}
                </button>
              </li>
            ))}
          </ul>
        )}

        {sessions.length > 0 && !query && (
          <div className="border-t border-ghost-border pt-3 flex items-center gap-2">
            <button
              onClick={deleteAll}
              onBlur={cancel}
              className={`px-2 py-0.5 rounded-full text-callout transition-colors ${isArmed('all') ? 'bg-ghost-error/15 text-ghost-error-text ring-1 ring-ghost-error' : 'bg-ghost-fill text-ghost-error-text hover:bg-ghost-fill-strong'}`}
            >
              {isArmed('all') ? 'Click again to delete all' : 'Delete all sessions'}
            </button>
            <span className="text-subhead text-ghost-text-tertiary">Encrypted on this machine, never uploaded.</span>
          </div>
        )}
      </div>
    </div>
  )
}
