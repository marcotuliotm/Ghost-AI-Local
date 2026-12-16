import { estimateTokens, promptBudget, transcriptTail } from './context'

// Speech coach: a grammar review of what the user said (the mic channel), with
// tips. Filler words are counted here; the model writes the review. Pure.

// What shows up as the user's chat message; the format lives in the system prompt.
export const COACH_REQUEST = 'Review the grammar of what I said and give me tips to improve.'

// Per-message chat-template overhead, as in lib/context.ts (system + speech + user)
const REQUEST_OVERHEAD_TOKENS = 3 * 4

// Filler words and phrases, English and Portuguese. Only ones that are almost
// always filler in speech: "like" and "so" are too often real words to count.
const FILLERS = [
  'um', 'uh', 'uhm', 'erm', 'hmm', 'you know', 'i mean', 'kind of', 'sort of', 'basically', 'actually', 'literally',
  'né', 'tipo', 'tipo assim', 'então', 'aí', 'daí', 'sabe', 'entendeu', 'meio que', 'basicamente', 'na verdade',
  'éé', 'ahn', 'hã', 'hum',
]

export interface FillerCount { word: string; count: number }

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * How often each filler appears in `text` (case-insensitive, whole words),
 * most frequent first. A longer filler ("tipo assim") isn't also counted as
 * the shorter one it contains ("tipo"). Only fillers said at least twice.
 */
export function countFillers(text: string, minCount = 2): FillerCount[] {
  let rest = ` ${text.toLowerCase()} `
  const counts: FillerCount[] = []
  // Longest first, removing each match so it isn't counted again inside a shorter one
  for (const word of [...FILLERS].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}(?![\\p{L}\\p{N}])`, 'gu')
    const matches = rest.match(re)
    if (!matches) continue
    rest = rest.replace(re, ' ')
    if (matches.length >= minCount) counts.push({ word, count: matches.length })
  }
  return counts.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
}

export function coachInstructions(): string {
  return `You are a friendly language coach. You get a transcript of what the user said out loud (one line per phrase, produced by speech recognition) and review its grammar.

Rules:
- The text comes from speech recognition: ignore punctuation and capitalization, and never flag something that is most likely a transcription error (a similar-sounding word, a cut-off phrase).
- This is spoken language: natural informal speech is fine. Flag real problems: agreement, verb tense, prepositions, articles, word order, false friends, wrong word choice, and phrasing a native speaker wouldn't use.
- Quote the user's words exactly. At most 8 corrections, the most important first. Never invent things the user didn't say.
- Corrections stay in the language the user spoke. Write everything else (headings, explanations and tips) in Brazilian Portuguese (pt-BR).

Reply with ONLY Markdown in exactly this structure:

## Resumo
1-3 sentences: how the speech reads overall and the main thing to work on.

## Correções
- "what was said" → "better version" — short explanation of the rule.

## Dicas
- 2-4 practical tips, based on the patterns above.

## Vícios de linguagem
- Comment on the filler words counted below (if any) and how to reduce them; otherwise "- Nenhum relevante."

If there is nothing to correct, write "- Nenhum erro relevante." under Correções and still give tips on fluency or vocabulary.`
}

export interface SpeechCoachRequest {
  prompt: string // user message
  systemPrompt: string // replaces the preset's system prompt for this request
  context: string // the user's speech (trimmed to fit) + filler counts
}

/**
 * Build the coach request from the user's own phrases. The speech is trimmed
 * from the start (keeping the most recent) so instructions + speech + request
 * fit in promptBudget(contextLength). Filler counts cover the whole speech.
 */
export function buildSpeechCoachRequest(speech: string, contextLength: number, reasoning = false): SpeechCoachRequest {
  const systemPrompt = coachInstructions()
  const fillers = countFillers(speech)
  const fillerLine = fillers.length > 0
    ? `Filler words counted: ${fillers.map(f => `"${f.word}" ×${f.count}`).join(', ')}.`
    : 'Filler words counted: none repeated.'
  const header = 'What the user said:\n'
  const available = promptBudget(contextLength, reasoning)
    - estimateTokens(systemPrompt) - estimateTokens(COACH_REQUEST) - estimateTokens(header + fillerLine) - REQUEST_OVERHEAD_TOKENS
  const trimmed = speech.trim()
  const fitted = estimateTokens(trimmed) > available ? transcriptTail(trimmed, Math.max(0, available)) : trimmed
  return {
    prompt: COACH_REQUEST,
    systemPrompt,
    context: fitted ? `${header}${fitted}\n\n${fillerLine}` : '',
  }
}
