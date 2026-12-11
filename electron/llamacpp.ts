import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import net from 'net'
import path from 'path'
import {
  catalogDownloadUrl,
  findCatalogModel,
  hasImages,
  LLAMACPP_IMAGE_ERROR,
  llamaCppFileName,
  llamaCppSupportsThinking,
  parseStreamLine,
  toDoneReason,
  toServerMessages,
  type LlamaCppInstalledModel,
  type ServerMessage,
} from '../src/lib/llamacpp'

// Built-in engine: runs GGUF models with llama.cpp's llama-server, started by
// the main process as a child process on 127.0.0.1 (random port, random API
// key), so Ghost AI works without Ollama installed. A separate process on
// purpose: inside Electron, llama.cpp's large weight buffers go through
// Chromium's allocator, which aborts the whole app on them; a crash of the
// server only fails the reply. Models live in `dir` (userData/llm-models) and
// are downloaded from huggingface.co only.

export interface GenerateOptions {
  reasoning: boolean
  signal?: AbortSignal
  // `thought` = a chunk of the model's reasoning, shown apart from the reply
  onChunk: (text: string, thought: boolean) => void
}

// A model loaded with a context window, ready to answer
export interface LoadedModel {
  // finishReason: 'stop' | 'length' (window full) | 'abort'
  generate(messages: ServerMessage[], options: GenerateOptions): Promise<{ finishReason?: string | null }>
  dispose(): Promise<void>
  // false once the model can no longer answer (e.g. its server exited)
  alive?(): boolean
}

export type ModelLoader = (filePath: string, contextSize: number) => Promise<LoadedModel>

export interface ChatRequest {
  model: string
  messages: Array<{ role: string; content: string; images?: string[] }>
  numCtx?: number
  // false turns reasoning off; omitted = the model reasons when it can
  think?: boolean
  signal?: AbortSignal
  onChunk?: (chunk: { content: string; thinking: string }) => void
}

export interface ChatResult {
  content: string
  thinking: string
  doneReason: 'stop' | 'length'
  aborted?: boolean
}

export interface DownloadProgress {
  id: string
  downloaded: number
  total: number
}

export const DEFAULT_CONTEXT_SIZE = 8192
const MIN_CONTEXT_SIZE = 2048
// A loaded model holds GBs of memory: free it after this long without a request
export const IDLE_UNLOAD_MS = 10 * 60 * 1000
const PARTIAL_SUFFIX = '.download'
const PROGRESS_INTERVAL_MS = 250

export class LlamaCppEngine {
  private loaded: { fileName: string; contextSize: number; model: LoadedModel } | null = null
  // One generation (or load) at a time: the context has a single sequence
  private queue: Promise<unknown> = Promise.resolve()
  private downloads = new Map<string, { promise: Promise<string>; controller: AbortController; progress: DownloadProgress }>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly dir: string,
    private readonly loader: ModelLoader,
    private readonly fetchImpl: typeof globalThis.fetch,
    private readonly idleUnloadMs = IDLE_UNLOAD_MS,
  ) {}

  // Downloaded GGUFs (partial downloads excluded)
  list(): LlamaCppInstalledModel[] {
    let names: string[] = []
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return []
    }
    return names
      .filter(n => n.toLowerCase().endsWith('.gguf'))
      .map(fileName => {
        const stat = fs.statSync(path.join(this.dir, fileName))
        return { fileName, size: stat.size, modifiedAt: stat.mtime.toISOString() }
      })
      .filter(m => m.size > 0)
      .sort((a, b) => a.fileName.localeCompare(b.fileName))
  }

  downloadsInProgress(): DownloadProgress[] {
    return [...this.downloads.values()].map(d => ({ ...d.progress }))
  }

  /**
   * Download a catalog model from huggingface.co. Resumes a previous partial
   * download; a second call for the same model shares the first. Resolves
   * with the GGUF file name once it is complete.
   */
  download(id: string, onProgress?: (p: DownloadProgress) => void): Promise<string> {
    const existing = this.downloads.get(id)
    if (existing) return existing.promise
    const model = findCatalogModel(id)
    if (!model) return Promise.reject(new Error(`Unknown built-in model: ${id}`))

    const controller = new AbortController()
    const progress: DownloadProgress = { id, downloaded: 0, total: model.sizeBytes }
    const promise = this.runDownload(catalogDownloadUrl(model), model.fileName, model.sizeBytes, progress, controller.signal, onProgress)
      .finally(() => this.downloads.delete(id))
    this.downloads.set(id, { promise, controller, progress })
    return promise
  }

  // Stop a download. The partial file is kept, so the next download resumes.
  cancelDownload(id: string): boolean {
    const d = this.downloads.get(id)
    d?.controller.abort()
    return Boolean(d)
  }

  // Delete a downloaded model (and any partial download of it)
  async remove(fileName: string): Promise<void> {
    if (!isSafeFileName(fileName)) throw new Error('Invalid model file')
    await this.enqueue(async () => {
      if (this.loaded?.fileName === fileName) await this.unload()
    })
    for (const p of [fileName, fileName + PARTIAL_SUFFIX]) {
      await fs.promises.rm(path.join(this.dir, p), { force: true })
    }
  }

  /**
   * Answer a chat with a downloaded model. Requests run one at a time, in
   * order (a background summary waits for the reply streaming before it).
   * Aborting keeps what was generated so far.
   */
  chat(req: ChatRequest): Promise<ChatResult> {
    this.clearIdleTimer()
    const run = this.enqueue(async () => {
      const fileName = llamaCppFileName(req.model)
      if (!fileName) throw new Error(`Not a built-in model: ${req.model}`)
      if (hasImages(req.messages)) throw new Error(LLAMACPP_IMAGE_ERROR)
      if (!fs.existsSync(path.join(this.dir, fileName))) {
        throw new Error(`${req.model} is not downloaded. Download it in Settings > Built-in engine.`)
      }
      if (req.signal?.aborted) return { content: '', thinking: '', doneReason: 'stop' as const, aborted: true }

      const model = await this.load(fileName, req.numCtx ?? DEFAULT_CONTEXT_SIZE)
      let content = ''
      let thinking = ''
      const { finishReason } = await model.generate(toServerMessages(req.messages), {
        reasoning: req.think !== false && llamaCppSupportsThinking(fileName),
        signal: req.signal,
        onChunk: (text, thought) => {
          if (!text) return
          if (thought) thinking += text
          else content += text
          req.onChunk?.(thought ? { content: '', thinking: text } : { content: text, thinking: '' })
        },
      })
      const aborted = Boolean(req.signal?.aborted) || finishReason === 'abort'
      return { content, thinking, doneReason: toDoneReason(finishReason), ...(aborted ? { aborted: true } : {}) }
    })
    run.finally(() => this.armIdleTimer()).catch(() => {})
    return run
  }

  async dispose(): Promise<void> {
    this.clearIdleTimer()
    for (const d of this.downloads.values()) d.controller.abort()
    await this.enqueue(() => this.unload())
  }

  // --- internals ---

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    // Keep the chain alive whatever this task does
    this.queue = run.catch(() => {})
    return run
  }

  private clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  // After the last request, unload the model if no other one comes in time
  private armIdleTimer() {
    this.clearIdleTimer()
    if (!this.loaded || this.idleUnloadMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.enqueue(() => this.unload()).catch(() => {})
    }, this.idleUnloadMs)
    this.idleTimer.unref?.()
  }

  // The model with this window, reloading when the file or the size changed
  // (or when its server died)
  private async load(fileName: string, numCtx: number): Promise<LoadedModel> {
    const contextSize = Math.max(MIN_CONTEXT_SIZE, Math.round(numCtx))
    const current = this.loaded
    if (current?.fileName === fileName && current.contextSize === contextSize && (current.model.alive?.() ?? true)) {
      return current.model
    }
    await this.unload()
    const model = await this.loader(path.join(this.dir, fileName), contextSize)
    this.loaded = { fileName, contextSize, model }
    return model
  }

  private async unload(): Promise<void> {
    const current = this.loaded
    this.loaded = null
    if (current) await current.model.dispose().catch(err => console.warn('[llama.cpp] dispose failed:', err))
  }

  private async runDownload(
    url: string,
    fileName: string,
    expectedSize: number,
    progress: DownloadProgress,
    signal: AbortSignal,
    onProgress?: (p: DownloadProgress) => void,
  ): Promise<string> {
    await fs.promises.mkdir(this.dir, { recursive: true })
    const target = path.join(this.dir, fileName)
    const partial = target + PARTIAL_SUFFIX
    if (fs.existsSync(target) && fs.statSync(target).size === expectedSize) return fileName

    let offset = fs.existsSync(partial) ? fs.statSync(partial).size : 0
    if (offset >= expectedSize) offset = 0
    const response = await this.fetchImpl(url, {
      signal,
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
    })
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`)
    // 206 = the server resumed; anything else starts over
    if (response.status !== 206) offset = 0
    if (!response.body) throw new Error('Download failed: empty response')

    progress.downloaded = offset
    progress.total = expectedSize
    onProgress?.({ ...progress })

    const out = fs.createWriteStream(partial, { flags: offset > 0 ? 'a' : 'w' })
    const reader = response.body.getReader()
    let lastReport = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!out.write(value)) await new Promise<void>(resolve => out.once('drain', () => resolve()))
        progress.downloaded += value.byteLength
        const now = Date.now()
        if (now - lastReport >= PROGRESS_INTERVAL_MS) {
          lastReport = now
          onProgress?.({ ...progress })
        }
      }
    } catch (err) {
      reader.cancel().catch(() => {})
      throw signal.aborted ? new Error('Download canceled') : err
    } finally {
      await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
    }

    const size = fs.statSync(partial).size
    if (size !== expectedSize) {
      // A wrong size means a corrupt or truncated file: start over next time
      await fs.promises.rm(partial, { force: true })
      throw new Error(`Download incomplete (${size} of ${expectedSize} bytes). Try again.`)
    }
    await fs.promises.rename(partial, target)
    onProgress?.({ ...progress, downloaded: expectedSize })
    return fileName
  }
}

function isSafeFileName(fileName: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.gguf$/.test(fileName) && !fileName.includes('..')
}

export const LLAMA_SERVER_BINARY = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'

// First llama-server that exists among `candidates` (bundled, dev, Homebrew)
export function resolveLlamaServer(candidates: string[], exists: (p: string) => boolean = fs.existsSync): string | null {
  return candidates.find(p => exists(p)) ?? null
}

export interface LlamaServerLoaderOptions {
  binaryPath: string
  // Requests to the local server (defaults to Node's fetch)
  fetchImpl?: typeof globalThis.fetch
  // How long a model may take to load (big models on slow disks)
  startTimeoutMs?: number
}

const STDERR_TAIL_CHARS = 4000
const HEALTH_POLL_MS = 250

// A free TCP port on 127.0.0.1
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error('No free port'))))
    })
  })
}

// Last non-empty lines of the server's output, for error messages
function lastLines(text: string, count = 3): string {
  return text.split('\n').map(l => l.trim()).filter(Boolean).slice(-count).join(' | ')
}

/**
 * The real loader: one llama-server process per loaded model, bound to
 * 127.0.0.1 with a random API key (other local apps can't use it). Its
 * Jinja chat template + reasoning parser split Gemma 4's thinking from the
 * reply; `enable_thinking` turns reasoning on per request. Nothing here
 * reaches the network.
 */
export function createLlamaServerLoader(options: LlamaServerLoaderOptions): ModelLoader {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const startTimeoutMs = options.startTimeoutMs ?? 5 * 60 * 1000

  return async (filePath, contextSize) => {
    const port = await freePort()
    const apiKey = crypto.randomBytes(24).toString('hex')
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }
    const args = [
      '--model', filePath,
      '--ctx-size', String(contextSize),
      '--host', '127.0.0.1',
      '--port', String(port),
      '--parallel', '1',
      '--jinja',
      '--reasoning-format', 'auto',
      '--no-webui',
    ]

    let stderr = ''
    let exited = false
    // The key goes in the environment, not argv (other users can read argv)
    const child: ChildProcess = spawn(options.binaryPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, LLAMA_API_KEY: apiKey },
    })
    const exitPromise = new Promise<void>(resolve => {
      child.once('exit', () => { exited = true; resolve() })
      child.once('error', err => { exited = true; stderr += `\n${err.message}`; resolve() })
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-STDERR_TAIL_CHARS)
    })

    const stop = async () => {
      if (exited) return
      child.kill('SIGTERM')
      const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, 5000)
      await exitPromise
      clearTimeout(timer)
    }

    // Wait until the model is loaded (/health answers 200; 503 while loading)
    const deadline = Date.now() + startTimeoutMs
    while (true) {
      if (exited) throw new Error(`The built-in engine could not load the model: ${lastLines(stderr) || 'llama-server exited'}`)
      if (Date.now() > deadline) {
        await stop()
        throw new Error('The built-in engine took too long to load the model.')
      }
      try {
        const res = await fetchImpl(`${base}/health`, { headers })
        if (res.ok) break
      } catch {
        // not listening yet
      }
      await Promise.race([new Promise(r => setTimeout(r, HEALTH_POLL_MS)), exitPromise])
    }

    return {
      alive: () => !exited,
      async generate(messages, { reasoning, signal, onChunk }) {
        let res: Response
        try {
          res = await fetchImpl(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers,
            signal,
            body: JSON.stringify({
              messages,
              stream: true,
              // Gemma's recommended sampling (as Ollama uses for gemma models)
              temperature: 1,
              top_k: 64,
              top_p: 0.95,
              cache_prompt: true,
              chat_template_kwargs: { enable_thinking: reasoning },
            }),
          })
        } catch (err) {
          if (signal?.aborted) return { finishReason: 'abort' }
          throw new Error(exited ? `The built-in engine stopped: ${lastLines(stderr)}` : String((err as Error)?.message ?? err))
        }
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '')
          let message = text
          try { message = JSON.parse(text)?.error?.message ?? text } catch { /* plain text */ }
          throw new Error(`The built-in engine failed (HTTP ${res.status}): ${message || res.statusText}`)
        }

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let finishReason: string | null = null
        const handle = (line: string) => {
          const delta = parseStreamLine(line)
          if (!delta) return false
          if (delta.reasoning) onChunk(delta.reasoning, true)
          if (delta.content) onChunk(delta.content, false)
          if (delta.finishReason) finishReason = delta.finishReason
          return delta.done
        }
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            if (lines.some(handle)) break
          }
          if (buffer) handle(buffer)
        } catch (err) {
          if (signal?.aborted) return { finishReason: 'abort' }
          throw err
        } finally {
          reader.cancel().catch(() => {})
        }
        return { finishReason }
      },
      dispose: stop,
    }
  }
}
