import { describe, it, expect } from 'vitest'
import { buildSpeechCoachRequest, coachInstructions, countFillers, COACH_REQUEST } from '../lib/coach'
import { estimateTokens, promptBudget } from '../lib/context'

describe('countFillers', () => {
  it('should count repeated fillers as whole words, most frequent first', () => {
    const text = 'Um, I think, um, we should, you know, ship it. Um yes, you know. Umbrella is not a filler.'
    expect(countFillers(text)).toEqual([
      { word: 'um', count: 3 },
      { word: 'you know', count: 2 },
    ])
  })

  it('should count Portuguese fillers, with accents, and not count a longer one twice', () => {
    const text = 'Tipo assim, a gente, né, precisa, tipo assim, entregar né. Tipo, amanhã. Tipo isso.'
    expect(countFillers(text)).toEqual([
      { word: 'né', count: 2 },
      { word: 'tipo', count: 2 },
      { word: 'tipo assim', count: 2 },
    ])
  })

  it('should leave out fillers said only once unless asked', () => {
    expect(countFillers('basically done')).toEqual([])
    expect(countFillers('basically done', 1)).toEqual([{ word: 'basically', count: 1 }])
  })
})

describe('buildSpeechCoachRequest', () => {
  it('should send the speech and the filler counts with the coach instructions', () => {
    const req = buildSpeechCoachRequest('I have went there yesterday\num, he don\'t know, um', 8192)
    expect(req.prompt).toBe(COACH_REQUEST)
    expect(req.systemPrompt).toBe(coachInstructions())
    expect(req.context).toContain('What the user said:\nI have went there yesterday')
    expect(req.context).toContain('Filler words counted: "um" ×2.')
  })

  it('should keep the most recent speech when it does not fit the budget', () => {
    const old = 'old words '.repeat(4000)
    const req = buildSpeechCoachRequest(`${old}\nthe latest phrase`, 4096)
    expect(req.context).toContain('the latest phrase')
    expect(estimateTokens(req.systemPrompt) + estimateTokens(req.context) + estimateTokens(req.prompt))
      .toBeLessThanOrEqual(promptBudget(4096))
  })

  it('should return no context without speech', () => {
    expect(buildSpeechCoachRequest('   ', 8192).context).toBe('')
  })

  it('should ask for pt-BR explanations and corrections in the spoken language', () => {
    const text = coachInstructions()
    expect(text).toContain('Brazilian Portuguese')
    expect(text).toContain('Corrections stay in the language the user spoke')
    for (const h of ['## Resumo', '## Correções', '## Dicas', '## Vícios de linguagem']) expect(text).toContain(h)
  })
})
