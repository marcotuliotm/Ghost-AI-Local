// Built-in engine (llama.cpp compiled into the app, src-tauri/src/engine.rs):
// model catalog, names, message conversion and stream parsing. Pure module.

// Built-in models are named with this prefix (e.g.
// "llama.cpp/gemma-4-E4B-it.Q4_K_M"): the GGUF file name without .gguf.
export const LLAMACPP_PREFIX = 'llama.cpp/'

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

// The model selected until the user picks another (Gemma 4 E4B)
export const DEFAULT_MODEL = llamaCppModelName(LLAMACPP_CATALOG.find(m => m.id === DEFAULT_LLAMACPP_MODEL_ID)!.fileName)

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
  // Whether the model's image support (vision projector) is downloaded
  vision?: boolean
}

// Installed GGUFs as model-list entries
export function toModelListEntry(model: LlamaCppInstalledModel) {
  return {
    name: llamaCppModelName(model.fileName),
    size: model.size,
    digest: '',
    modified_at: model.modifiedAt,
    capabilities: llamaCppSupportsThinking(model.fileName) ? ['completion', 'thinking'] : ['completion'],
  }
}

// A label for the UI: the catalog name (every model is built-in, so no
// suffix), else the name as is
export function llamaCppLabel(modelName: string): string {
  const fileName = llamaCppFileName(modelName)
  const known = fileName ? catalogModelForFile(fileName) : undefined
  return known ? known.label : modelName
}

// How a model name is shown: by its catalog label, else as is
export function modelDisplayName(modelName: string): string {
  return isLlamaCppModel(modelName) ? llamaCppLabel(modelName) : modelName
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${parseFloat((bytes / Math.pow(1024, i)).toFixed(1))} ${units[i]}`
}

interface ModelCapabilities {
  name: string
  capabilities?: string[]
}

export function supportsThinking(model: ModelCapabilities | undefined): boolean {
  return Boolean(model?.capabilities?.includes('thinking'))
}

/**
 * Whether requests to `modelName` will reason: the Reasoning setting is on and
 * the model can think. An unknown model (list not loaded yet) counts as
 * reasoning, so the bigger reply reserve errs on the safe side.
 */
export function isReasoningActive(reasoning: boolean, modelName: string, models: ModelCapabilities[]): boolean {
  if (!reasoning) return false
  const model = models.find(m => m.name === modelName)
  return !model?.capabilities || supportsThinking(model)
}
