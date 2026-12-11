import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createLlamaServerLoader, LlamaCppEngine, resolveLlamaServer, type GenerateOptions, type LoadedModel, type ModelLoader } from '../../electron/llamacpp'
import { findCatalogModel, LLAMACPP_IMAGE_ERROR, type ServerMessage } from '../lib/llamacpp'

const E2B = findCatalogModel('gemma-4-e2b')!
const MODEL = 'llama.cpp/gemma-4-E2B-it.Q4_K_M'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-llm-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

// Pretend the GGUF is downloaded (content doesn't matter to the fake loader)
const install = (fileName = E2B.fileName) => fs.writeFileSync(path.join(dir, fileName), 'gguf')

type Script = (messages: ServerMessage[], opts: GenerateOptions) => Promise<{ finishReason?: string | null }>

// Fake loader: records loads/disposals and replies with `script`
function fakeLoader(script: Script = async (_h, o) => { o.onChunk('hi', false); return { finishReason: 'stop' } }) {
  const loads: { file: string; contextSize: number }[] = []
  const disposed: string[] = []
  const loader: ModelLoader = async (filePath, contextSize) => {
    loads.push({ file: path.basename(filePath), contextSize })
    const model: LoadedModel = {
      generate: script,
      dispose: async () => { disposed.push(path.basename(filePath)) },
    }
    return model
  }
  return { loader, loads, disposed }
}

// Response with a streamed body made of `chunks`
function bodyResponse(chunks: Uint8Array[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })
  return new Response(stream, { status })
}

describe('LlamaCppEngine models', () => {
  it('should list downloaded GGUFs, not partial downloads', () => {
    install()
    fs.writeFileSync(path.join(dir, 'gemma-4-E4B-it.Q4_K_M.gguf.download'), 'partial')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
    const engine = new LlamaCppEngine(dir, fakeLoader().loader, vi.fn())
    expect(engine.list().map(m => m.fileName)).toEqual([E2B.fileName])
  })

  it('should return an empty list when the folder does not exist yet', () => {
    const engine = new LlamaCppEngine(path.join(dir, 'missing'), fakeLoader().loader, vi.fn())
    expect(engine.list()).toEqual([])
  })
})

describe('LlamaCppEngine downloads', () => {
  // A tiny stand-in for the catalog file size
  const withSize = (size: number) => {
    const original = E2B.sizeBytes
    E2B.sizeBytes = size
    return () => { E2B.sizeBytes = original }
  }

  it('should download from huggingface.co into the models folder, with progress', async () => {
    const restore = withSize(6)
    try {
      const fetchImpl = vi.fn(async () => bodyResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]))
      const engine = new LlamaCppEngine(dir, fakeLoader().loader, fetchImpl as any)
      const progress = vi.fn()
      await expect(engine.download('gemma-4-e2b', progress)).resolves.toBe(E2B.fileName)
      expect(new URL((fetchImpl.mock.calls[0] as any[])[0]).hostname).toBe('huggingface.co')
      expect(fs.readFileSync(path.join(dir, E2B.fileName))).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]))
      expect(fs.existsSync(path.join(dir, E2B.fileName + '.download'))).toBe(false)
      expect(progress).toHaveBeenLastCalledWith({ id: 'gemma-4-e2b', downloaded: 6, total: 6 })
    } finally {
      restore()
    }
  })

  it('should resume a partial download with a Range request', async () => {
    const restore = withSize(6)
    try {
      fs.writeFileSync(path.join(dir, E2B.fileName + '.download'), Buffer.from([1, 2]))
      const fetchImpl = vi.fn(async () => bodyResponse([new Uint8Array([3, 4, 5, 6])], 206))
      const engine = new LlamaCppEngine(dir, fakeLoader().loader, fetchImpl as any)
      await engine.download('gemma-4-e2b')
      expect((fetchImpl.mock.calls[0] as any[])[1].headers).toEqual({ Range: 'bytes=2-' })
      expect(fs.readFileSync(path.join(dir, E2B.fileName))).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]))
    } finally {
      restore()
    }
  })

  it('should start over when the server ignores the Range request', async () => {
    const restore = withSize(3)
    try {
      fs.writeFileSync(path.join(dir, E2B.fileName + '.download'), Buffer.from([9, 9]))
      const fetchImpl = vi.fn(async () => bodyResponse([new Uint8Array([1, 2, 3])], 200))
      const engine = new LlamaCppEngine(dir, fakeLoader().loader, fetchImpl as any)
      await engine.download('gemma-4-e2b')
      expect(fs.readFileSync(path.join(dir, E2B.fileName))).toEqual(Buffer.from([1, 2, 3]))
    } finally {
      restore()
    }
  })

  it('should reject a file of the wrong size and not install it', async () => {
    const restore = withSize(10)
    try {
      const engine = new LlamaCppEngine(dir, fakeLoader().loader, (async () => bodyResponse([new Uint8Array([1, 2, 3])])) as any)
      await expect(engine.download('gemma-4-e2b')).rejects.toThrow(/incomplete/)
      expect(engine.list()).toEqual([])
      expect(fs.existsSync(path.join(dir, E2B.fileName + '.download'))).toBe(false)
    } finally {
      restore()
    }
  })

  it('should report HTTP errors and unknown models', async () => {
    const engine = new LlamaCppEngine(dir, fakeLoader().loader, (async () => new Response('nope', { status: 404 })) as any)
    await expect(engine.download('gemma-4-e2b')).rejects.toThrow('HTTP 404')
    await expect(engine.download('not-in-catalog')).rejects.toThrow(/Unknown/)
  })

  it('should cancel a download, keep the partial file and share concurrent calls', async () => {
    const restore = withSize(100)
    try {
      let pull!: () => void
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]))
            pull = () => controller.error(init.signal?.reason ?? new Error('aborted'))
            init.signal?.addEventListener('abort', () => pull())
          },
        })
        return new Response(stream, { status: 200 })
      })
      const engine = new LlamaCppEngine(dir, fakeLoader().loader, fetchImpl as any)
      const first = engine.download('gemma-4-e2b')
      const second = engine.download('gemma-4-e2b')
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(engine.downloadsInProgress()).toHaveLength(1))
      expect(engine.cancelDownload('gemma-4-e2b')).toBe(true)
      await expect(first).rejects.toThrow('Download canceled')
      await expect(second).rejects.toThrow('Download canceled')
      expect(fs.existsSync(path.join(dir, E2B.fileName + '.download'))).toBe(true)
      expect(engine.downloadsInProgress()).toEqual([])
    } finally {
      restore()
    }
  })
})

describe('LlamaCppEngine chat', () => {
  it('should stream the reply and the reasoning separately', async () => {
    install()
    const { loader, loads } = fakeLoader(async (messages, o) => {
      expect(messages).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'Hi' }])
      expect(o.reasoning).toBe(true)
      o.onChunk('Let me think', true)
      o.onChunk('Hello', false)
      o.onChunk(' there', false)
      return { finishReason: 'stop' }
    })
    const engine = new LlamaCppEngine(dir, loader, vi.fn())
    const chunks: unknown[] = []
    const res = await engine.chat({
      model: MODEL,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Hi' }],
      numCtx: 4096,
      onChunk: c => chunks.push(c),
    })
    expect(res).toEqual({ content: 'Hello there', thinking: 'Let me think', doneReason: 'stop' })
    expect(chunks).toEqual([
      { content: '', thinking: 'Let me think' },
      { content: 'Hello', thinking: '' },
      { content: ' there', thinking: '' },
    ])
    expect(loads).toEqual([{ file: E2B.fileName, contextSize: 4096 }])
  })

  it('should turn reasoning off with think: false and report a full window', async () => {
    install()
    const engine = new LlamaCppEngine(dir, fakeLoader(async (_h, o) => {
      expect(o.reasoning).toBe(false)
      return { finishReason: 'length' }
    }).loader, vi.fn())
    const res = await engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }], think: false })
    expect(res.doneReason).toBe('length')
  })

  it('should refuse images, unknown names and models not downloaded', async () => {
    const engine = new LlamaCppEngine(dir, fakeLoader().loader, vi.fn())
    await expect(engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/not downloaded/)
    install()
    await expect(engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x', images: ['abc'] }] }))
      .rejects.toThrow(LLAMACPP_IMAGE_ERROR)
    await expect(engine.chat({ model: 'gemma4:latest', messages: [] })).rejects.toThrow(/Not a built-in model/)
  })

  it('should keep the partial reply when aborted', async () => {
    install()
    const controller = new AbortController()
    const engine = new LlamaCppEngine(dir, fakeLoader(async (_h, o) => {
      o.onChunk('Partial', false)
      controller.abort()
      return { finishReason: 'abort' }
    }).loader, vi.fn())
    const res = await engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x' }], signal: controller.signal })
    expect(res).toMatchObject({ content: 'Partial', aborted: true })
  })

  it('should run requests one at a time, in order', async () => {
    install()
    const order: string[] = []
    const engine = new LlamaCppEngine(dir, fakeLoader(async (messages, o) => {
      const text = messages.find(m => m.role === 'user')!.content
      order.push(`start ${text}`)
      await new Promise(r => setTimeout(r, 10))
      order.push(`end ${text}`)
      o.onChunk(text, false)
      return {}
    }).loader, vi.fn())
    const [a, b] = await Promise.all([
      engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'one' }] }),
      engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'two' }] }),
    ])
    expect([a.content, b.content]).toEqual(['one', 'two'])
    expect(order).toEqual(['start one', 'end one', 'start two', 'end two'])
  })

  it('should keep working after a failed request', async () => {
    install()
    let calls = 0
    const engine = new LlamaCppEngine(dir, fakeLoader(async (_h, o) => {
      if (++calls === 1) throw new Error('boom')
      o.onChunk('ok', false)
      return {}
    }).loader, vi.fn())
    await expect(engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow('boom')
    await expect(engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })).resolves.toMatchObject({ content: 'ok' })
  })

  it('should reuse the loaded model and reload it for another window or file', async () => {
    install()
    install('gemma-4-E4B-it.Q4_K_M.gguf')
    const { loader, loads, disposed } = fakeLoader()
    const engine = new LlamaCppEngine(dir, loader, vi.fn())
    const msg = [{ role: 'user', content: 'x' }]
    await engine.chat({ model: MODEL, messages: msg, numCtx: 8192 })
    await engine.chat({ model: MODEL, messages: msg, numCtx: 8192 })
    expect(loads).toHaveLength(1)
    await engine.chat({ model: MODEL, messages: msg, numCtx: 16384 })
    await engine.chat({ model: 'llama.cpp/gemma-4-E4B-it.Q4_K_M', messages: msg, numCtx: 16384 })
    expect(loads.map(l => `${l.file}@${l.contextSize}`)).toEqual([
      `${E2B.fileName}@8192`,
      `${E2B.fileName}@16384`,
      'gemma-4-E4B-it.Q4_K_M.gguf@16384',
    ])
    expect(disposed).toEqual([E2B.fileName, E2B.fileName])
  })

  it('should unload a model before deleting it', async () => {
    install()
    fs.writeFileSync(path.join(dir, E2B.fileName + '.download'), 'old partial')
    const { loader, disposed } = fakeLoader()
    const engine = new LlamaCppEngine(dir, loader, vi.fn())
    await engine.chat({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })
    await engine.remove(E2B.fileName)
    expect(disposed).toEqual([E2B.fileName])
    expect(fs.readdirSync(dir)).toEqual([])
    await expect(engine.remove('../etc/passwd')).rejects.toThrow('Invalid model file')
  })

  it('should reload a model whose server died', async () => {
    install()
    let alive = true
    const loads: number[] = []
    const loader: ModelLoader = async () => {
      loads.push(1)
      alive = true
      return { generate: async (_m, o) => { o.onChunk('ok', false); return {} }, dispose: async () => {}, alive: () => alive }
    }
    const engine = new LlamaCppEngine(dir, loader, vi.fn())
    const msg = [{ role: 'user', content: 'x' }]
    await engine.chat({ model: MODEL, messages: msg })
    alive = false
    await engine.chat({ model: MODEL, messages: msg })
    expect(loads).toHaveLength(2)
  })

  it('should unload the model after a while without requests', async () => {
    vi.useFakeTimers()
    try {
      install()
      const { loader, loads, disposed } = fakeLoader()
      const engine = new LlamaCppEngine(dir, loader, vi.fn(), 60_000)
      const msg = [{ role: 'user', content: 'x' }]
      await engine.chat({ model: MODEL, messages: msg })
      await vi.advanceTimersByTimeAsync(30_000)
      // A request in between restarts the wait
      await engine.chat({ model: MODEL, messages: msg })
      await vi.advanceTimersByTimeAsync(45_000)
      expect(disposed).toEqual([])
      await vi.advanceTimersByTimeAsync(20_000)
      expect(disposed).toEqual([E2B.fileName])
      await engine.chat({ model: MODEL, messages: msg })
      expect(loads).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

// A stand-in llama-server: same flags, /health, auth and streamed replies
const FAKE_SERVER = `#!/usr/bin/env node
const http = require('http')
const args = process.argv.slice(2)
const arg = name => args[args.indexOf(name) + 1]
if (arg('--model').includes('broken')) { console.error('error loading model: bad magic'); process.exit(1) }
const key = process.env.LLAMA_API_KEY
http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401); return res.end() }
  if (req.url === '/health') { res.writeHead(200); return res.end('{"status":"ok"}') }
  let body = ''
  req.on('data', d => (body += d))
  req.on('end', () => {
    const { messages, chat_template_kwargs } = JSON.parse(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish = null) => res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\\n\\n')
    if (chat_template_kwargs.enable_thinking) send({ reasoning_content: 'thinking...' })
    send({ content: 'ctx=' + arg('--ctx-size') + ' ' })
    send({ content: messages[messages.length - 1].content }, 'stop')
    res.end('data: [DONE]\\n\\n')
  })
}).listen(Number(arg('--port')), arg('--host'))
`

describe('createLlamaServerLoader', () => {
  const fakeServer = () => {
    const bin = path.join(dir, 'fake-llama-server.cjs')
    fs.writeFileSync(bin, FAKE_SERVER, { mode: 0o755 })
    return bin
  }

  it('should start the server, stream the reply and stop it', async () => {
    const load = createLlamaServerLoader({ binaryPath: fakeServer() })
    const model = await load(path.join(dir, 'model.gguf'), 4096)
    const chunks: [string, boolean][] = []
    const res = await model.generate([{ role: 'user', content: 'hello' }], {
      reasoning: true,
      onChunk: (text, thought) => chunks.push([text, thought]),
    })
    expect(res.finishReason).toBe('stop')
    expect(chunks).toEqual([['thinking...', true], ['ctx=4096 ', false], ['hello', false]])
    expect(model.alive?.()).toBe(true)
    await model.dispose()
    expect(model.alive?.()).toBe(false)
  })

  it('should report why the model could not load', async () => {
    const load = createLlamaServerLoader({ binaryPath: fakeServer() })
    await expect(load(path.join(dir, 'broken.gguf'), 4096)).rejects.toThrow(/could not load the model: error loading model: bad magic/)
  })

  it('should fail clearly when the binary is missing', async () => {
    const load = createLlamaServerLoader({ binaryPath: path.join(dir, 'no-such-server') })
    await expect(load(path.join(dir, 'model.gguf'), 4096)).rejects.toThrow(/could not load the model/)
  })

  it('should pick the first llama-server that exists', () => {
    expect(resolveLlamaServer(['/a', '/b', '/c'], p => p !== '/a')).toBe('/b')
    expect(resolveLlamaServer(['/a'], () => false)).toBeNull()
  })
})
