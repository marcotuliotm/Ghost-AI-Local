import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Rust side (vault.rs / docs.rs) faked in memory
const files = new Map<string, string>()
let index: string | null = null
let picked: { canceled: boolean; files: unknown[] } = { canceled: true, files: [] }
let legacy: { sessions: { id: string; data: string }[]; failed: number; keyFound?: boolean } = { sessions: [], failed: 0 }
let legacyDone: string[] = []
const invoke = vi.fn(async (cmd: string, args: any = {}) => {
  switch (cmd) {
    case 'sessions_status': return { encrypted: true }
    case 'sessions_load': return { sessions: [...files.values()] }
    case 'sessions_write': files.set(args.id, args.data); return { success: true }
    case 'sessions_remove': files.delete(args.id); return undefined
    case 'sessions_remove_all': files.clear(); return undefined
    case 'docs_index_load': return { index }
    case 'docs_index_save': index = args.data; return { success: true }
    case 'docs_pick': return picked
    case 'sessions_legacy_scan': return { count: legacy.sessions.length + legacy.failed }
    case 'sessions_legacy_read': return legacy
    case 'sessions_legacy_done': legacyDone.push(...args.ids); return undefined
    default: throw new Error(`unexpected ${cmd}`)
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...(a as [string, any])) }))

const { TauriSessionStore } = await import('../platform/tauriSessions')
const { TauriDocumentStore } = await import('../platform/tauriDocuments')

const ID = '0b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b'
const session = (over: Record<string, unknown> = {}) => ({
  id: ID, startedAt: 1, updatedAt: 1, title: 'Call', model: 'm', preset: 'General', transcript: 'You: hello there', messages: [], ...over,
})

beforeEach(() => {
  files.clear()
  index = null
  picked = { canceled: true, files: [] }
  legacy = { sessions: [], failed: 0 }
  legacyDone = []
  invoke.mockClear()
})

describe('TauriSessionStore', () => {
  it('saves sanitized sessions and reads them back in a new run', async () => {
    const store = new TauriSessionStore()
    expect(await store.save({ ...session(), messages: [{ role: 'user', content: 'q', timestamp: 1, screenshot: 'data:x' }] })).toEqual({ success: true })
    expect(files.get(ID)).not.toContain('data:x') // screenshots never reach the disk
    expect(await store.save({ id: '../x' })).toEqual({ success: false })
    const reopened = new TauriSessionStore()
    expect((await reopened.get(ID))?.transcript).toBe('You: hello there')
    expect((await reopened.search('hello')).map(s => s.id)).toEqual([ID])
    expect(await reopened.search('missing')).toEqual([])
  })

  it('refuses to save a session deleted this run, and deletes all', async () => {
    const store = new TauriSessionStore()
    await store.save(session())
    await store.delete(ID)
    expect(files.size).toBe(0)
    expect(await store.save(session())).toEqual({ success: false, deleted: true })
    const other = '1b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b'
    await store.save(session({ id: other }))
    await store.deleteAll()
    expect(files.size).toBe(0)
    expect(await store.search('')).toEqual([])
  })
})

describe('TauriSessionStore: importing the Electron app\'s sessions', () => {
  it('saves them sanitized, keeps sessions already here and remembers the ids', async () => {
    const kept = '1b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b'
    const store = new TauriSessionStore()
    await store.save(session({ id: kept, title: 'Already here' }))
    legacy = {
      sessions: [
        { id: ID, data: JSON.stringify({ ...session(), messages: [{ role: 'user', content: 'q', timestamp: 1, screenshot: 'data:x' }] }) },
        { id: kept, data: JSON.stringify(session({ id: kept, title: 'Old copy' })) },
        { id: '2b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b', data: 'not json' },
      ],
      failed: 1,
      keyFound: true,
    }
    expect(await store.legacyCount()).toBe(4)
    expect(await store.importLegacy()).toEqual({ imported: 1, failed: 2, keyFound: true })
    expect(files.get(ID)).not.toContain('data:x')
    expect((await store.get(kept))?.title).toBe('Already here')
    expect((await store.search('')).map(s => s.id).sort()).toEqual([ID, kept].sort())
    expect(legacyDone.sort()).toEqual([ID, kept].sort())
  })
})

describe('TauriDocumentStore', () => {
  it('adds picked files, reports unreadable ones and keeps the index', async () => {
    picked = {
      canceled: false,
      files: [
        { name: 'cv.md', ext: 'md', size: 40, text: '# Experience\nTen years of Rust and TypeScript at Acme.' },
        { name: 'scan.pdf', ext: 'pdf', size: 10, text: '   ' },
        { name: 'x.png', ext: 'png', size: 1, error: 'Unsupported file type (use .txt, .md or .pdf)' },
      ],
    }
    const store = new TauriDocumentStore()
    const res = await store.add(null, null)
    expect(res.added.map(d => d.name)).toEqual(['cv.md'])
    expect(res.errors.map(e => e.name)).toEqual(['scan.pdf', 'x.png'])
    expect(JSON.parse(index!).docs).toHaveLength(1)

    const reopened = new TauriDocumentStore()
    expect((await reopened.list())[0]).toMatchObject({ name: 'cv.md', enabled: true, chunkCount: 1 })
    // Everything fits: sent in full whatever the question
    expect((await reopened.search('why you?', null, null, 6, 1000)).map(c => c.docName)).toEqual(['cv.md'])
    // Ranked otherwise
    expect((await reopened.search('Rust experience', null, null, 6, 0))[0].text).toContain('Rust')
    const id = (await reopened.list())[0].id
    await reopened.setEnabled(id, false)
    expect(await reopened.hasEnabled()).toBe(false)
    await reopened.remove(id)
    expect(await reopened.list()).toEqual([])
  })

  it('embeds chunks when an embedding model is available', async () => {
    picked = { canceled: false, files: [{ name: 'a.txt', ext: 'txt', size: 5, text: 'alpha beta gamma' }] }
    const embed = vi.fn(async (texts: string[]) => texts.map(() => [3, 4]))
    const store = new TauriDocumentStore()
    const res = await store.add(embed, 'nomic-embed-text')
    expect(res.added[0].embeddingModel).toBe('nomic-embed-text')
    expect(JSON.parse(index!).docs[0].chunks[0].embedding).toEqual([0.6, 0.8])
  })

  it('returns canceled when the dialog is closed', async () => {
    expect(await new TauriDocumentStore().add(null, null)).toEqual({ added: [], errors: [], canceled: true })
  })
})
