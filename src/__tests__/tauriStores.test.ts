import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Rust side (docs.rs) faked in memory
let index: string | null = null
let picked: { canceled: boolean; files: unknown[] } = { canceled: true, files: [] }
const invoke = vi.fn(async (cmd: string, args: any = {}) => {
  switch (cmd) {
    case 'docs_index_load': return { index }
    case 'docs_index_save': index = args.data; return { success: true }
    case 'docs_pick': return picked
    default: throw new Error(`unexpected ${cmd}`)
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...(a as [string, any])) }))

const { TauriDocumentStore } = await import('../platform/tauriDocuments')

beforeEach(() => {
  index = null
  picked = { canceled: true, files: [] }
  invoke.mockClear()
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
