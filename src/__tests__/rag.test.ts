import { describe, it, expect } from 'vitest'
import { chunkTokens, documentsSystemMessage, fitChunks, uniqueSources } from '../lib/rag'

// Chunking and keyword ranking are tested in Rust (src-tauri/src/documents.rs)
describe('prompt helpers', () => {
  it('should fit chunks best-first in the token budget', () => {
    const chunks = [
      { docName: 'a', text: 'x'.repeat(400), score: 3 },
      { docName: 'b', text: 'y'.repeat(4000), score: 2 },
      { docName: 'c', text: 'z'.repeat(400), score: 1 },
    ]
    expect(fitChunks(chunks, 300).map(c => c.docName)).toEqual(['a', 'c'])
  })

  it('should label excerpts with their document', () => {
    const msg = documentsSystemMessage([{ docName: 'cv.pdf', text: 'React dev', score: 1 }])
    expect(msg).toContain('[cv.pdf]\nReact dev')
    expect(msg).toContain('do not invent')
    expect(uniqueSources([{ docName: 'a', text: '', score: 1 }, { docName: 'a', text: '', score: 1 }, { docName: 'b', text: '', score: 1 }])).toEqual(['a', 'b'])
  })

  it('should count the document label in the cost of an excerpt', () => {
    expect(chunkTokens({ docName: 'cv.md', text: 'x'.repeat(40) })).toBe(10 + 2 + 4)
  })
})
