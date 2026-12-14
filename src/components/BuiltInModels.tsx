import { useState } from 'react'
import { useLlamaCpp } from '../hooks/useLlamaCpp'
import {
  catalogModelForFile,
  formatBytes,
  LLAMA_SERVER_MISSING,
  LLAMACPP_CATALOG,
  llamaCppModelName,
  type LlamaCppCatalogModel,
  type LlamaCppInstalledModel,
} from '../lib/llamacpp'

interface BuiltInModelsProps {
  // The model in use (or about to be, in Settings before Save)
  selectedModel: string
  onUse: (modelName: string) => void
  // After a download or a delete (refresh the model list)
  onChange?: () => void
  // Onboarding: only the catalog, no notes
  compact?: boolean
}

const BUTTON_CLASS = 'px-2 py-0.5 rounded-full text-callout bg-ghost-fill text-ghost-text hover:bg-ghost-fill-strong transition-colors disabled:opacity-40'

/**
 * Gemma 4 models for the built-in engine (llama.cpp's llama-server, bundled): download
 * from huggingface.co, cancel/resume, use, delete. No Ollama needed.
 */
export function BuiltInModels({ selectedModel, onUse, onChange, compact }: BuiltInModelsProps) {
  const { installed, downloads, errors, engineAvailable, imageSupport, download, cancel, remove } = useLlamaCpp(onChange)
  // Delete asks for a second click
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const installedByFile = new Map(installed.map(m => [m.fileName, m]))
  // GGUFs copied into the folder by hand are listed too
  const extra = installed.filter(m => !catalogModelForFile(m.fileName))

  const renderInstalled = (file: LlamaCppInstalledModel, model?: LlamaCppCatalogModel) => {
    const name = llamaCppModelName(file.fileName)
    const active = name === selectedModel
    return (
      <div className="flex items-center gap-1">
        <span className="text-subhead text-ghost-text-muted">Downloaded · {formatBytes(file.size)}</span>
        <span className="ml-auto" />
        {model && file.vision === false && (
          <button onClick={() => download(model.id)} className={BUTTON_CLASS} title="Lets this model read screenshots">
            Add image support{model.visionSizeBytes ? ` · ${formatBytes(model.visionSizeBytes)}` : ''}
          </button>
        )}
        {active ? (
          <span className="text-callout text-ghost-accent">In use</span>
        ) : (
          <button onClick={() => onUse(name)} className={BUTTON_CLASS}>Use</button>
        )}
        <button
          onClick={() => {
            if (confirmDelete !== file.fileName) return setConfirmDelete(file.fileName)
            setConfirmDelete(null)
            remove(file.fileName)
          }}
          className={BUTTON_CLASS}
        >
          {confirmDelete === file.fileName ? 'Confirm delete' : 'Delete'}
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-2" data-testid="builtin-models">
      {!engineAvailable && <p className="text-callout text-ghost-warning" role="status">{LLAMA_SERVER_MISSING}</p>}
      {LLAMACPP_CATALOG.map(model => {
        const file = installedByFile.get(model.fileName)
        const progress = downloads[model.id]
        const pct = progress && progress.total > 0 ? Math.floor((progress.downloaded / progress.total) * 100) : 0
        const totalBytes = progress && progress.total > 0 ? progress.total : model.sizeBytes
        return (
          <div key={model.id} className="space-y-0.5" data-testid={`builtin-${model.id}`}>
            <div className="text-body text-ghost-text">
              {model.label}
              <span className="ml-1 text-subhead text-ghost-text-muted">{formatBytes(model.sizeBytes)} · {model.description}</span>
            </div>
            {file && !progress ? renderInstalled(file, model) : progress ? (
              <div className="flex items-center gap-2">
                <div className="flex-1 bg-ghost-fill rounded-full h-1 overflow-hidden" role="progressbar" aria-valuenow={pct}>
                  <div className="bg-ghost-accent h-1 rounded-full transition-all duration-300" style={{ width: `${Math.max(2, pct)}%` }} />
                </div>
                <span className="text-subhead text-ghost-text-muted tabular-nums">
                  {pct}% of {formatBytes(totalBytes)}
                </span>
                <button onClick={() => cancel(model.id)} className={BUTTON_CLASS}>Cancel</button>
              </div>
            ) : (
              <button onClick={() => download(model.id)} className={BUTTON_CLASS}>Download</button>
            )}
            {errors[model.id] && <p className="text-callout text-ghost-error" role="alert">{errors[model.id]}</p>}
          </div>
        )
      })}
      {extra.map(file => (
        <div key={file.fileName} className="space-y-0.5">
          <div className="text-body text-ghost-text">{file.fileName.replace(/\.gguf$/i, '')}</div>
          {renderInstalled(file)}
        </div>
      ))}
      {!compact && (
        <p className="text-subhead text-ghost-text-muted opacity-60">
          Runs with llama.cpp on this Mac — no Ollama needed. Models download once from huggingface.co (a canceled download resumes).{' '}
          {imageSupport
            ? 'Image support (to read screenshots) downloads with each model.'
            : 'Text only: screenshots need a vision model in Ollama.'}
        </p>
      )}
    </div>
  )
}
