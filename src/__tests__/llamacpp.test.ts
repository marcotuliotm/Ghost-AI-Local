import { describe, it, expect } from 'vitest'
import {
  catalogDownloadUrl,
  findCatalogModel,
  hasImages,
  isLlamaCppModel,
  LLAMACPP_CATALOG,
  llamaCppFileName,
  llamaCppModelName,
  modelDisplayName,
  parseStreamLine,
  toDoneReason,
  toModelListEntry,
  toServerMessages,
} from '../lib/llamacpp'

describe('built-in model names', () => {
  it('should map GGUF files to prefixed model names and back', () => {
    const name = llamaCppModelName('gemma-4-E4B-it.Q4_K_M.gguf')
    expect(name).toBe('llama.cpp/gemma-4-E4B-it.Q4_K_M')
    expect(isLlamaCppModel(name)).toBe(true)
    expect(llamaCppFileName(name)).toBe('gemma-4-E4B-it.Q4_K_M.gguf')
  })

  it('should not treat Ollama models as built-in', () => {
    expect(isLlamaCppModel('gemma4:latest')).toBe(false)
    expect(isLlamaCppModel('hf.co/user/model:Q4_K_M')).toBe(false)
    expect(isLlamaCppModel('llama.cpp/')).toBe(false)
    expect(llamaCppFileName('gemma4:latest')).toBeNull()
  })

  it('should refuse names that would leave the models folder', () => {
    expect(llamaCppFileName('llama.cpp/../secrets')).toBeNull()
    expect(llamaCppFileName('llama.cpp/a/b')).toBeNull()
    expect(llamaCppFileName('llama.cpp/..')).toBeNull()
    expect(llamaCppFileName('llama.cpp/.hidden')).toBeNull()
  })

  it('should show catalog models by label', () => {
    expect(modelDisplayName('llama.cpp/gemma-4-E4B-it.Q4_K_M')).toBe('Gemma 4 E4B (built-in)')
    expect(modelDisplayName('llama.cpp/my-own-model')).toBe('llama.cpp/my-own-model')
    expect(modelDisplayName('gemma4:latest')).toBe('gemma4:latest')
  })
})

describe('catalog', () => {
  it('should download only from huggingface.co', () => {
    for (const model of LLAMACPP_CATALOG) {
      expect(new URL(catalogDownloadUrl(model)).hostname).toBe('huggingface.co')
      expect(model.fileName).toMatch(/\.gguf$/)
      expect(model.sizeBytes).toBeGreaterThan(1e9)
    }
    expect(findCatalogModel('gemma-4-e4b')?.fileName).toBe('gemma-4-E4B-it.Q4_K_M.gguf')
    expect(findCatalogModel('nope')).toBeUndefined()
  })

  it('should list installed Gemma 4 files as reasoning-capable models', () => {
    const entry = toModelListEntry({ fileName: 'gemma-4-E2B-it.Q4_K_M.gguf', size: 42, modifiedAt: '2026-01-01T00:00:00.000Z' })
    expect(entry).toMatchObject({ name: 'llama.cpp/gemma-4-E2B-it.Q4_K_M', size: 42, capabilities: ['completion', 'thinking'] })
    expect(toModelListEntry({ fileName: 'other.gguf', size: 1, modifiedAt: '' }).capabilities).toEqual(['completion'])
  })
})

describe('toServerMessages', () => {
  it('should join the system messages first and keep the turns', () => {
    const messages = toServerMessages([
      { role: 'system', content: 'You are Ghost AI.' },
      { role: 'system', content: '[Transcript]\nA: hi' },
      { role: 'user', content: 'Question 1' },
      { role: 'assistant', content: 'Answer 1' },
      { role: 'user', content: 'Question 2' },
    ])
    expect(messages).toEqual([
      { role: 'system', content: 'You are Ghost AI.\n\n[Transcript]\nA: hi' },
      { role: 'user', content: 'Question 1' },
      { role: 'assistant', content: 'Answer 1' },
      { role: 'user', content: 'Question 2' },
    ])
  })

  it('should merge consecutive turns from the same side and drop images', () => {
    expect(toServerMessages([
      { role: 'user', content: 'a', images: ['abc'] },
      { role: 'user', content: 'b' },
      { role: 'tool', content: 'ignored' },
    ])).toEqual([{ role: 'user', content: 'a\n\nb' }])
  })

  it('should detect attached images', () => {
    expect(hasImages([{ role: 'user', content: 'x', images: ['abc'] }])).toBe(true)
    expect(hasImages([{ role: 'user', content: 'x', images: [] }, { role: 'user', content: 'y' }])).toBe(false)
  })

  it('should map finish reasons to Ollama done reasons', () => {
    expect(toDoneReason('length')).toBe('length')
    expect(toDoneReason('stop')).toBe('stop')
    expect(toDoneReason(null)).toBe('stop')
  })
})

describe('parseStreamLine', () => {
  const line = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}`

  it('should split reasoning from the reply', () => {
    expect(parseStreamLine(line({ reasoning_content: 'Hmm' }))).toEqual({ content: '', reasoning: 'Hmm', finishReason: null, done: false })
    expect(parseStreamLine(line({ content: 'Hi' }))).toEqual({ content: 'Hi', reasoning: '', finishReason: null, done: false })
    expect(parseStreamLine(line({}, 'length'))?.finishReason).toBe('length')
  })

  it('should recognize the end and skip lines without data', () => {
    expect(parseStreamLine('data: [DONE]')?.done).toBe(true)
    expect(parseStreamLine('')).toBeNull()
    expect(parseStreamLine(': keep-alive')).toBeNull()
    expect(parseStreamLine('data: {not json')).toBeNull()
    expect(parseStreamLine('data: {"choices":[]}')).toBeNull()
  })

  it('should throw the server error', () => {
    expect(() => parseStreamLine('data: {"error":{"message":"context full"}}')).toThrow('context full')
  })
})
