import { describe, it, expect } from 'vitest'
import {
  catalogDownloadUrl,
  findCatalogModel,
  isLlamaCppModel,
  isReasoningActive,
  supportsThinking,
  DEFAULT_MODEL,
  LLAMACPP_CATALOG,
  llamaCppFileName,
  llamaCppModelName,
  modelDisplayName,
  toModelListEntry,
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

describe('reasoning', () => {
  it('should read the capabilities', () => {
    expect(supportsThinking({ name: 'a', capabilities: ['completion', 'thinking'] })).toBe(true)
    expect(supportsThinking({ name: 'b', capabilities: ['completion'] })).toBe(false)
    expect(supportsThinking(undefined)).toBe(false)
  })

  it('should reason only with the setting on and a thinking model', () => {
    const models = [
      { name: 'llama.cpp/gemma-4-E4B-it.Q4_K_M', capabilities: ['completion', 'thinking'] },
      { name: 'llama.cpp/other', capabilities: ['completion'] },
      { name: 'llama.cpp/unknown' },
    ]
    expect(isReasoningActive(true, models[0].name, models)).toBe(true)
    expect(isReasoningActive(false, models[0].name, models)).toBe(false)
    expect(isReasoningActive(true, models[1].name, models)).toBe(false)
    expect(isReasoningActive(true, models[2].name, models)).toBe(true)
    expect(isReasoningActive(true, 'not-listed', [])).toBe(true)
  })

  it('should default to the recommended built-in model', () => {
    expect(DEFAULT_MODEL).toBe('llama.cpp/gemma-4-E4B-it.Q4_K_M')
  })
})
