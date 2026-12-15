import { describe, it, expect } from 'vitest'
import {
  AI_TITLE_MIN_CHARS,
  cleanTitle,
  hasSessionContent,
  sessionContentSize,
  sessionTitle,
  shouldRetitle,
  titleSource,
  toSessionMessages,
} from '../lib/sessions'
import type { ChatMessage } from '../types'

const msg = (over: Partial<ChatMessage>): ChatMessage => ({ id: 'm', role: 'user', content: 'hi', timestamp: 1, ...over })

describe('toSessionMessages', () => {
  it('should drop screenshots, reasoning, system and empty messages', () => {
    const out = toSessionMessages([
      msg({ role: 'system', content: 'sys' }),
      msg({ content: 'What is this?', screenshot: 'data:image/png;base64,AAAA' }),
      msg({ role: 'assistant', content: 'A chart', thinking: 'long reasoning', sources: ['cv.pdf'] }),
      msg({ role: 'assistant', content: '  ', isStreaming: true }),
      msg({ role: 'assistant', content: '## Summary', kind: 'notes' }),
    ])
    expect(out).toEqual([
      { role: 'user', content: 'What is this?', timestamp: 1, hadScreenshot: true },
      { role: 'assistant', content: 'A chart', timestamp: 1, sources: ['cv.pdf'] },
      { role: 'assistant', content: '## Summary', timestamp: 1, kind: 'notes' },
    ])
    expect(JSON.stringify(out)).not.toContain('base64')
    expect(JSON.stringify(out)).not.toContain('reasoning')
  })

  it('should tell when there is anything to save', () => {
    expect(hasSessionContent([], '')).toBe(false)
    expect(hasSessionContent([msg({ role: 'system' })], '  ')).toBe(false)
    expect(hasSessionContent([], 'You: hi')).toBe(true)
    expect(hasSessionContent([msg({})], '')).toBe(true)
  })
})

describe('sessionTitle', () => {
  it('should use the first question, else the transcript without the speaker label', () => {
    expect(sessionTitle([{ role: 'assistant', content: 'x', timestamp: 0 }, { role: 'user', content: 'How do I\nanswer?', timestamp: 0 }], '')).toBe('How do I answer?')
    expect(sessionTitle([], 'Maria: let us start with the budget\nYou: ok')).toBe('let us start with the budget')
    expect(sessionTitle([], '')).toBe('Untitled session')
    expect(sessionTitle([{ role: 'user', content: 'a'.repeat(100), timestamp: 0 }], '')).toHaveLength(60)
  })
})

describe('generated titles', () => {
  const user = (content: string) => ({ role: 'user' as const, content, timestamp: 0 })
  const answer = (content: string, kind?: 'notes') => ({ role: 'assistant' as const, content, timestamp: 0, ...(kind ? { kind } : {}) })

  it('should ask for a title once there is enough text, then each time it doubles', () => {
    expect(shouldRetitle(AI_TITLE_MIN_CHARS - 1, 0)).toBe(false)
    expect(shouldRetitle(AI_TITLE_MIN_CHARS, 0)).toBe(true)
    expect(shouldRetitle(300, 200)).toBe(false)
    expect(shouldRetitle(400, 200)).toBe(true)
    expect(sessionContentSize([user(' ab '), answer('cde')], '  You: hi ')).toBe(12)
  })

  it('should read the latest meeting notes when there are any', () => {
    const source = titleSource([user('q'), answer('old notes', 'notes'), answer('## Summary\nBudget review', 'notes')], 'You: hi')
    expect(source).toBe('Meeting notes:\n## Summary\nBudget review')
  })

  it('should read the questions and the transcript, or the first answer without one', () => {
    expect(titleSource([user('How do I\nanswer?'), answer('Say yes')], 'Maria: hello')).toBe('Questions asked:\n- How do I answer?\n\nTranscript:\nMaria: hello')
    expect(titleSource([user('What is on screen?'), answer('A login form')], '')).toBe('Questions asked:\n- What is on screen?\n\nAnswer:\nA login form')
  })

  it('should keep the beginning and the end of long text', () => {
    const source = titleSource([], `You: START ${'x'.repeat(5000)} END`, 1000)
    expect(source.length).toBeLessThanOrEqual(1000)
    expect(source).toContain('START')
    expect(source).toContain('END')
  })

  it('should clean the model reply into a title', () => {
    expect(cleanTitle('"Revisão do orçamento de marketing."')).toBe('Revisão do orçamento de marketing')
    expect(cleanTitle('\nTitle: **System design interview**\nextra')).toBe('System design interview')
    expect(cleanTitle('# Título: Entrevista técnica')).toBe('Entrevista técnica')
    expect(cleanTitle('  ')).toBe('')
    expect(cleanTitle('a'.repeat(100))).toHaveLength(60)
  })
})
