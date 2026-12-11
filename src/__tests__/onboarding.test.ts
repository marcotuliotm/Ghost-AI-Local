import { describe, it, expect } from 'vitest'
import { missingRequired, setupSteps, toPermissionStatus } from '../lib/onboarding'

const ready = { ollamaConnected: true, modelCount: 2, micStatus: 'granted' as const, screenStatus: 'granted' as const, whisperStatus: 'ready' as const }

describe('setup steps', () => {
  it('should be complete when everything is in place', () => {
    expect(setupSteps(ready).every(s => s.done)).toBe(true)
    expect(missingRequired(setupSteps(ready))).toEqual([])
  })

  it('should require Ollama, a model and Whisper, but not the permissions', () => {
    const steps = setupSteps({ ...ready, micStatus: 'denied', screenStatus: 'not-determined' })
    expect(missingRequired(steps)).toEqual([])
    expect(steps.filter(s => !s.done).map(s => s.id)).toEqual(['microphone', 'screen'])

    const missing = missingRequired(setupSteps({ ...ready, ollamaConnected: false, whisperStatus: 'loading' }))
    expect(missing.map(s => s.id)).toEqual(['ollama', 'model', 'whisper'])
  })

  it('should not count models while Ollama is down', () => {
    const steps = setupSteps({ ...ready, ollamaConnected: false })
    expect(steps.find(s => s.id === 'model')?.done).toBe(false)
  })

  it('should not need Ollama once a built-in model is downloaded', () => {
    const steps = setupSteps({ ...ready, ollamaConnected: false, modelCount: 1, builtInModelCount: 1 })
    expect(steps.find(s => s.id === 'ollama')).toMatchObject({ done: false, optional: true })
    expect(steps.find(s => s.id === 'model')?.done).toBe(true)
    expect(missingRequired(steps)).toEqual([])
  })

  it('should not count built-in models as Ollama models', () => {
    // Ollama is up but only the built-in model is listed: still a model to use
    const steps = setupSteps({ ...ready, modelCount: 1, builtInModelCount: 1 })
    expect(steps.find(s => s.id === 'model')?.done).toBe(true)
    // Without built-in models Ollama stays required
    expect(setupSteps({ ...ready, ollamaConnected: false }).find(s => s.id === 'ollama')?.optional).toBe(false)
  })

  it('should map unknown permission values', () => {
    expect(toPermissionStatus('granted')).toBe('granted')
    expect(toPermissionStatus('something')).toBe('unknown')
    expect(toPermissionStatus(undefined)).toBe('unknown')
  })
})
