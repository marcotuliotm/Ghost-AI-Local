// Built-in engine (llama.cpp's llama-server, run by the main process as a
// local child process): model catalog, names, message conversion and stream
// parsing. Pure module, shared by the renderer and electron/llamacpp.ts.

// Built-in models appear in the same model list as Ollama's, under this prefix
// (e.g. "llama.cpp/gemma-4-E4B-it.Q4_K_M"), so the main process can tell where
// a request goes from the model name alone.
export const LLAMACPP_PREFIX = 'llama.cpp/'

export const LLAMACPP_IMAGE_ERROR =
  'The built-in engine (llama.cpp) is text-only. To analyze screenshots, pick a vision model in Ollama (e.g. gemma3:4b).'

export const LLAMA_SERVER_MISSING =
  "The built-in engine (llama-server) isn't installed. In development run `npm run llama-server`, or install it with `brew install llama.cpp`."

export interface LlamaCppCatalogModel {
  id: string
  label: string
  // Hugging Face repository and GGUF file (downloaded from huggingface.co only)
  repo: string
  fileName: string
  sizeBytes: number
  description: string
  // Image support (vision projector) the Tauri version downloads with the model
  visionSizeBytes?: number
}

// Gemma 4 instruction-tuned GGUFs, Q4_K_M (best size/quality trade-off).
// Sizes are the files' exact byte counts, shown before downloading.
export const LLAMACPP_CATALOG: LlamaCppCatalogModel[] = [
  {
    id: 'gemma-4-e2b',
    label: 'Gemma 4 E2B',
    repo: 'giladgd/gemma-4-E2B-it-GGUF',
    fileName: 'gemma-4-E2B-it.Q4_K_M.gguf',
    sizeBytes: 3_455_404_448,
    visionSizeBytes: 557_368_256,
    description: 'Fastest. Works on 8 GB of memory.',
  },
  {
    id: 'gemma-4-e4b',
    label: 'Gemma 4 E4B',
    repo: 'giladgd/gemma-4-E4B-it-GGUF',
    fileName: 'gemma-4-E4B-it.Q4_K_M.gguf',
    sizeBytes: 5_390_341_568,
    visionSizeBytes: 559_875_008,
    description: 'Recommended. Needs 16 GB of memory.',
  },
  {
    id: 'gemma-4-12b',
    label: 'Gemma 4 12B',
    repo: 'giladgd/gemma-4-12B-it-GGUF',
    fileName: 'gemma-4-12B-it.Q4_K_M.gguf',
    sizeBytes: 7_381_382_336,
    visionSizeBytes: 158_987_904,
    description: 'Best answers, slower. Needs 24 GB of memory.',
  },
]

export const DEFAULT_LLAMACPP_MODEL_ID = 'gemma-4-e4b'

export function isLlamaCppModel(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith(LLAMACPP_PREFIX) && name.length > LLAMACPP_PREFIX.length
}

// "gemma-4-E4B-it.Q4_K_M.gguf" -> "llama.cpp/gemma-4-E4B-it.Q4_K_M"
export function llamaCppModelName(fileName: string): string {
  return LLAMACPP_PREFIX + fileName.replace(/\.gguf$/i, '')
}

/**
 * The GGUF file a built-in model name refers to, or null when the name isn't
 * one (or would escape the models folder: no path separators, no dot-dot).
 */
export function llamaCppFileName(modelName: unknown): string | null {
  if (!isLlamaCppModel(modelName)) return null
  const stem = modelName.slice(LLAMACPP_PREFIX.length)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stem) || stem.includes('..')) return null
  return `${stem}.gguf`
}

export function findCatalogModel(id: unknown): LlamaCppCatalogModel | undefined {
  return LLAMACPP_CATALOG.find(m => m.id === id)
}

export function catalogModelForFile(fileName: string): LlamaCppCatalogModel | undefined {
  return LLAMACPP_CATALOG.find(m => m.fileName === fileName)
}

// Direct download URL on huggingface.co (the only host the engine contacts)
export function catalogDownloadUrl(model: LlamaCppCatalogModel): string {
  return `https://huggingface.co/${model.repo}/resolve/main/${encodeURIComponent(model.fileName)}`
}

// Gemma 4 can reason (Gemma4ChatWrapper's "thought" segments); others: unknown
export function llamaCppSupportsThinking(fileName: string): boolean {
  return /gemma-?4/i.test(fileName)
}

export interface LlamaCppInstalledModel {
  fileName: string
  size: number
  modifiedAt: string
  // Tauri version: whether the model's image support is downloaded (absent in Electron)
  vision?: boolean
}

// Installed GGUFs in the shape of an Ollama /api/tags entry, for the model list
export function toModelListEntry(model: LlamaCppInstalledModel) {
  return {
    name: llamaCppModelName(model.fileName),
    size: model.size,
    digest: '',
    modified_at: model.modifiedAt,
    capabilities: llamaCppSupportsThinking(model.fileName) ? ['completion', 'thinking'] : ['completion'],
  }
}

// A label for the UI: the catalog name, else the file stem
export function llamaCppLabel(modelName: string): string {
  const fileName = llamaCppFileName(modelName)
  const known = fileName ? catalogModelForFile(fileName) : undefined
  return known ? `${known.label} (built-in)` : modelName
}

// How a model name is shown: built-in models by their label, Ollama's as is
export function modelDisplayName(modelName: string): string {
  return isLlamaCppModel(modelName) ? llamaCppLabel(modelName) : modelName
}

interface ChatMessageIn {
  role: string
  content: string
  images?: string[]
}

export interface ServerMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * Ollama-style messages -> llama-server chat messages. System messages
 * (system prompt, transcript, documents) are joined into one at the start,
 * since chat templates expect a single system turn. Consecutive turns from
 * the same side are joined too (Gemma's template requires alternating turns).
 * Images are dropped (the engine refuses them before this).
 */
export function toServerMessages(messages: ChatMessageIn[]): ServerMessage[] {
  const system = messages.filter(m => m.role === 'system').map(m => m.content.trim()).filter(Boolean)
  const out: ServerMessage[] = system.length ? [{ role: 'system', content: system.join('\n\n') }] : []
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const last = out[out.length - 1]
    if (last?.role === m.role) last.content = `${last.content}\n\n${m.content}`
    else out.push({ role: m.role, content: m.content })
  }
  return out
}

export function hasImages(messages: ChatMessageIn[]): boolean {
  return messages.some(m => Array.isArray(m.images) && m.images.length > 0)
}

// llama-server finish reasons -> Ollama's done_reason ('length' = window full)
export function toDoneReason(finishReason: string | null | undefined): 'stop' | 'length' {
  return finishReason === 'length' ? 'length' : 'stop'
}

export interface StreamDelta {
  content: string
  reasoning: string
  finishReason: string | null
  done: boolean
}

/**
 * One line of llama-server's streamed reply (OpenAI-style server-sent events:
 * `data: {json}` lines, `data: [DONE]` at the end). Returns null for lines
 * that carry nothing (blank lines, comments, keep-alives).
 */
export function parseStreamLine(line: string): StreamDelta | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]') return { content: '', reasoning: '', finishReason: null, done: true }
  let json: any
  try {
    json = JSON.parse(payload)
  } catch {
    return null
  }
  if (json?.error) throw new Error(String(json.error.message ?? json.error))
  const choice = json?.choices?.[0]
  if (!choice) return null
  const delta = choice.delta ?? {}
  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    reasoning: typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '',
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    done: false,
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${parseFloat((bytes / Math.pow(1024, i)).toFixed(1))} ${units[i]}`
}
