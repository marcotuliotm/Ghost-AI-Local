import { invoke } from '@tauri-apps/api/core'
import {
  chunkText,
  chunkTokens,
  MAX_CHUNKS_PER_DOCUMENT,
  normalizeVector,
  rankChunks,
  tokenize,
  TOP_K,
  type DocumentInfo,
  type IndexedChunk,
  type RetrievedChunk,
} from '../lib/rag'

// Texts → vectors with a local Ollama embedding model, or null (keyword search only)
export type Embedder = ((texts: string[], kind: 'query' | 'document') => Promise<number[][]>) | null

interface StoredChunk {
  text: string
  embedding?: number[]
}

interface StoredDocument extends Omit<DocumentInfo, 'chunkCount'> {
  chunks: StoredChunk[]
}

// A file the user picked, read by Rust (src-tauri/src/docs.rs)
interface PickedFile {
  name: string
  ext: string
  size: number
  text?: string
  error?: string
}

const EMBED_BATCH = 16

/**
 * Documents for retrieval (chunking, optional embeddings, hybrid ranking, all
 * documents in full when they fit, see src/lib/rag.ts), with file reading — PDF text included —
 * and the index file (`<data>/documents/index.json`) in Rust.
 */
export class TauriDocumentStore {
  private docs: StoredDocument[] = []
  private loading: Promise<void> | null = null
  private tokenCache = new Map<string, string[][]>()

  private load(): Promise<void> {
    this.loading ??= invoke<{ index: string | null }>('docs_index_load').then(
      res => {
        try {
          const raw = res.index ? JSON.parse(res.index) : null
          if (Array.isArray(raw?.docs)) this.docs = raw.docs
        } catch {
          this.docs = []
        }
      },
      () => {},
    )
    return this.loading
  }

  private async save() {
    const res = await invoke<{ success: boolean; error?: string }>('docs_index_save', { data: JSON.stringify({ version: 1, docs: this.docs }) })
    if (!res.success) console.error('[documents] Could not save the index:', res.error)
  }

  private info(d: StoredDocument): DocumentInfo {
    const { chunks, ...rest } = d
    return { ...rest, chunkCount: chunks.length }
  }

  async list(): Promise<DocumentInfo[]> {
    await this.load()
    return this.docs.map(d => this.info(d))
  }

  private async embedChunks(chunks: StoredChunk[], embed: NonNullable<Embedder>) {
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      const batch = chunks.slice(i, i + EMBED_BATCH)
      const vectors = await embed(batch.map(c => c.text), 'document')
      batch.forEach((c, j) => { c.embedding = vectors[j] ? normalizeVector(vectors[j]) : undefined })
    }
  }

  /** The user picks files (native dialog); each is chunked and, when possible, embedded. */
  async add(embed: Embedder, embeddingModel: string | null) {
    const picked = await invoke<{ canceled: boolean; files: PickedFile[] }>('docs_pick')
    if (picked.canceled) return { added: [], errors: [], canceled: true }
    await this.load()
    const added: DocumentInfo[] = []
    const errors: { name: string; error: string }[] = []
    for (const file of picked.files) {
      if (file.error || file.text === undefined) {
        errors.push({ name: file.name, error: file.error || 'Could not read the file' })
        continue
      }
      const chunks: StoredChunk[] = chunkText(file.text).slice(0, MAX_CHUNKS_PER_DOCUMENT).map(t => ({ text: t }))
      if (chunks.length === 0) {
        errors.push({ name: file.name, error: 'No text found (scanned PDFs need OCR first)' })
        continue
      }
      let model: string | null = null
      if (embed) {
        try {
          await this.embedChunks(chunks, embed)
          model = embeddingModel
        } catch (err) {
          console.warn('[documents] Embedding failed, keyword search only:', err)
          chunks.forEach(c => { delete c.embedding })
        }
      }
      const doc: StoredDocument = {
        id: crypto.randomUUID(), name: file.name, ext: file.ext, size: file.size, addedAt: Date.now(), enabled: true, embeddingModel: model, chunks,
      }
      this.docs.push(doc)
      added.push(this.info(doc))
    }
    if (added.length > 0) await this.save()
    return { added, errors }
  }

  async remove(id: string) {
    await this.load()
    this.docs = this.docs.filter(d => d.id !== id)
    this.tokenCache.delete(id)
    await this.save()
  }

  async setEnabled(id: string, enabled: boolean) {
    await this.load()
    const doc = this.docs.find(d => d.id === id)
    if (!doc) return
    doc.enabled = enabled
    await this.save()
  }

  /** Embed documents that aren't embedded with `embeddingModel` yet. */
  async reindex(embed: NonNullable<Embedder>, embeddingModel: string) {
    await this.load()
    let count = 0
    for (const doc of this.docs) {
      if (doc.embeddingModel === embeddingModel) continue
      await this.embedChunks(doc.chunks, embed)
      doc.embeddingModel = embeddingModel
      count++
    }
    if (count > 0) await this.save()
    return count
  }

  private tokens(doc: StoredDocument): string[][] {
    let t = this.tokenCache.get(doc.id)
    if (!t) {
      t = doc.chunks.map(c => tokenize(c.text))
      this.tokenCache.set(doc.id, t)
    }
    return t
  }

  async hasEnabled(): Promise<boolean> {
    await this.load()
    return this.docs.some(d => d.enabled)
  }

  /** Excerpts of the enabled documents for a query: all of them when they fit `maxTokens`, else the best ranked */
  async search(query: string, embed: Embedder, embeddingModel: string | null, k = TOP_K, maxTokens = 0): Promise<RetrievedChunk[]> {
    await this.load()
    const enabled = this.docs.filter(d => d.enabled)
    if (enabled.length === 0) return []
    const all = enabled.flatMap(d => d.chunks.map(c => ({ docName: d.name, text: c.text, score: 1 })))
    if (maxTokens > 0 && all.reduce((n, c) => n + chunkTokens(c), 0) <= maxTokens) return all
    if (!query.trim()) return []
    let queryEmbedding: number[] | null = null
    if (embed && embeddingModel && enabled.some(d => d.embeddingModel === embeddingModel)) {
      try {
        queryEmbedding = normalizeVector((await embed([query], 'query'))[0])
      } catch (err) {
        console.warn('[documents] Query embedding failed, keyword search only:', err)
      }
    }
    const indexed: IndexedChunk[] = enabled.flatMap(d => {
      const tokens = this.tokens(d)
      const sameModel = d.embeddingModel === embeddingModel
      return d.chunks.map((c, i) => ({ docName: d.name, text: c.text, tokens: tokens[i], embedding: sameModel ? c.embedding : undefined }))
    })
    return rankChunks(query, indexed, queryEmbedding, k)
  }
}
