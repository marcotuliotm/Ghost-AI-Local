import { useCallback, useEffect, useState } from 'react'
import type { DocumentInfo } from '../lib/rag'
import { useConfirmClick } from '../hooks/useConfirmClick'

interface DocumentsPanelProps {
  onBack: () => void
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * The user's documents (CV, job description, agenda, notes...) whose relevant
 * excerpts are sent with each request. Files are read, indexed and searched
 * (by keywords) on this machine, in the app itself.
 */
export function DocumentsPanel({ onBack }: DocumentsPanelProps) {
  const [docs, setDocs] = useState<DocumentInfo[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<{ name: string; error: string }[]>([])
  // Removing drops the document's index: the file has to be picked and read again
  const { isArmed, confirm, cancel } = useConfirmClick()

  const refresh = useCallback(async () => {
    try {
      const res = await window.ghostAPI.docsList()
      setDocs(res.docs)
      setProblem(res.problem ?? null)
    } catch { /* keep the current list */ }
  }, [])

  useEffect(() => { refresh() }, [refresh])

  const handleAdd = async () => {
    setBusy(true)
    setErrors([])
    try {
      const res = await window.ghostAPI.docsAdd()
      setErrors(res.errors ?? [])
      await refresh()
    } catch (e) {
      setErrors([{ name: "Couldn't add documents", error: errorText(e) }])
    } finally {
      setBusy(false)
    }
  }

  // A failed toggle or removal used to do nothing visible: say so and keep the list as it is
  const run = async (doc: DocumentInfo, verb: string, call: () => Promise<{ docs: DocumentInfo[] }>) => {
    setErrors([])
    try {
      setDocs((await call()).docs)
    } catch (e) {
      setErrors([{ name: doc.name, error: `couldn't ${verb}: ${errorText(e)}` }])
    }
  }
  const toggle = (doc: DocumentInfo) =>
    run(doc, doc.enabled ? 'turn off' : 'turn on', () => window.ghostAPI.docsSetEnabled(doc.id, !doc.enabled))
  const remove = (doc: DocumentInfo) =>
    confirm(`doc:${doc.id}`, () => run(doc, 'remove', () => window.ghostAPI.docsRemove(doc.id)))

  return (
    <div className="w-full h-full flex flex-col glass overflow-hidden animate-fade-in">
      <div className="toolbar">
        <div className="flex items-center gap-2">
          <button onClick={onBack} className="p-1 rounded hover:bg-ghost-fill-strong transition-colors no-drag" title="Back" aria-label="Back">
            <svg className="w-4 h-4 text-ghost-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <span className="text-body font-semibold text-ghost-text">Documents</span>
        </div>
        <button
          onClick={handleAdd}
          disabled={busy}
          className="px-3 py-1 rounded-full bg-ghost-accent hover:bg-ghost-accent-hover text-body text-white transition-colors no-drag disabled:opacity-40"
        >
          {busy ? 'Adding...' : 'Add'}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 no-drag">
        <p className="text-callout text-ghost-text-muted leading-relaxed">
          Add your CV, a job description, an agenda or notes (.pdf, .txt, .md). The most relevant excerpts of the documents that are on go along with each question, Suggest reply and Auto request. Files are read and indexed on this machine only.
        </p>

        {problem ? (
          <p className="text-callout text-ghost-error-text break-words" role="alert">{problem}</p>
        ) : docs.length === 0 ? (
          <p className="text-callout text-ghost-text-tertiary italic">No documents yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {docs.map(doc => (
              <li key={doc.id} className="flex items-center gap-2 bg-ghost-fill rounded-lg px-2 py-1.5">
                <input
                  type="checkbox"
                  checked={doc.enabled}
                  onChange={() => toggle(doc)}
                  aria-label={`Use ${doc.name}`}
                  className="accent-ghost-accent"
                />
                <div className="flex-1 min-w-0">
                  <div className={`text-body truncate ${doc.enabled ? 'text-ghost-text' : 'text-ghost-text-muted line-through'}`} title={doc.name}>
                    {doc.name}
                  </div>
                  <div className="text-subhead text-ghost-text-muted">
                    {formatSize(doc.size)} · {doc.chunkCount} excerpt{doc.chunkCount === 1 ? '' : 's'}
                  </div>
                </div>
                <button
                  onClick={() => remove(doc)}
                  onBlur={cancel}
                  className={`rounded transition-colors ${isArmed(`doc:${doc.id}`)
                    ? 'px-2 py-0.5 text-callout bg-ghost-error/15 text-ghost-error-text ring-1 ring-ghost-error'
                    : 'p-1 text-ghost-text-muted hover:text-ghost-error-text hover:bg-ghost-fill-strong'}`}
                  title={isArmed(`doc:${doc.id}`) ? `Click again to remove ${doc.name}` : `Remove ${doc.name}`}
                  aria-label={isArmed(`doc:${doc.id}`) ? `Click again to remove ${doc.name}` : `Remove ${doc.name}`}
                >
                  {isArmed(`doc:${doc.id}`) ? 'Click again to remove' : '×'}
                </button>
              </li>
            ))}
          </ul>
        )}

        {errors.length > 0 && (
          <div className="space-y-0.5" role="alert">
            {errors.map((e, i) => (
              <p key={i} className="text-callout text-ghost-error-text">{e.name}: {e.error}</p>
            ))}
          </div>
        )}

      </div>
    </div>
  )
}
