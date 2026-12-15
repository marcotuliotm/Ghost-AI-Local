// Document excerpts in the prompt: budget fitting and the system message.
// Chunking, the index and keyword search (BM25) run in Rust
// (src-tauri/src/documents.rs). Nothing here touches the network.

import { estimateTokens } from './context'

// Share of the prompt budget document excerpts may take
export const DOCUMENTS_SHARE = 0.25

export interface DocumentInfo {
  id: string
  name: string
  ext: string
  size: number
  addedAt: number
  enabled: boolean
  chunkCount: number
}

export interface RetrievedChunk {
  docName: string
  text: string
  score: number
}

// Prompt cost of one excerpt (text + its [document] label)
export function chunkTokens(c: { docName: string; text: string }): number {
  return estimateTokens(c.text) + estimateTokens(c.docName) + 4
}

// Best-first chunks that fit `maxTokens` (a chunk that doesn't fit is skipped)
export function fitChunks(chunks: RetrievedChunk[], maxTokens: number): RetrievedChunk[] {
  const out: RetrievedChunk[] = []
  let used = 0
  for (const c of chunks) {
    const cost = chunkTokens(c)
    if (used + cost > maxTokens) continue
    out.push(c)
    used += cost
  }
  return out
}

export function documentsSystemMessage(chunks: RetrievedChunk[]): string {
  const body = chunks.map(c => `[${c.docName}]\n${c.text}`).join('\n\n')
  return `Excerpts from the user's own documents (e.g. CV, job description, agenda, notes), retrieved for this request. Use them when relevant and say which document you relied on; do not invent details they don't contain:\n\n${body}`
}

export function uniqueSources(chunks: RetrievedChunk[]): string[] {
  return [...new Set(chunks.map(c => c.docName))]
}
