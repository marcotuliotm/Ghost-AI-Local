// Ghost Gemma UI: plain JS over Tauri's global API (no bundler).
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event

const $ = id => document.getElementById(id)
const state = { messages: [], streaming: null, downloads: {}, errors: {}, catalog: [], installed: [] }

const fmtBytes = n => n >= 1e9 ? (n / 1073741824).toFixed(1) + ' GB' : (n / 1048576).toFixed(0) + ' MB'

// --- models ---
async function refreshModels() {
  const list = await invoke('list_models')
  state.catalog = list.catalog
  state.installed = list.installed
  for (const id of list.downloading) state.downloads[id] ??= { downloaded: 0, total: 0 }
  const select = $('model')
  const previous = select.value
  select.innerHTML = ''
  for (const m of list.installed) {
    const opt = document.createElement('option')
    opt.value = m.file
    opt.textContent = `${m.label} (${fmtBytes(m.size)})`
    opt.title = m.folder
    select.append(opt)
  }
  if (!list.installed.length) select.innerHTML = '<option value="">No model downloaded</option>'
  if (previous && list.installed.some(m => m.file === previous)) select.value = previous
  if (!list.installed.length) $('models-panel').hidden = false
  renderCatalog()
}

function renderCatalog() {
  const root = $('catalog')
  root.innerHTML = ''
  for (const m of state.catalog) {
    const installed = state.installed.find(i => i.file === m.file)
    const d = state.downloads[m.id]
    const row = document.createElement('div')
    row.className = 'model-row'
    const info = document.createElement('div')
    info.className = 'info'
    info.innerHTML = `<div><strong></strong> <span class="muted small"></span></div>`
    info.querySelector('strong').textContent = m.label
    info.querySelector('span').textContent = `${fmtBytes(m.size)} · ${m.description}`
    const button = document.createElement('button')
    button.className = 'pill'
    if (installed) {
      button.textContent = 'Downloaded'
      button.disabled = true
    } else if (d) {
      const pct = d.total ? Math.floor(d.downloaded * 100 / d.total) : 0
      info.insertAdjacentHTML('beforeend', `<div class="bar"><div style="width:${Math.max(2, pct)}%"></div></div><div class="small muted">${pct}% of ${fmtBytes(m.size)}</div>`)
      button.textContent = 'Cancel'
      button.onclick = () => invoke('cancel_download', { id: m.id })
    } else {
      button.textContent = 'Download'
      button.onclick = async () => {
        delete state.errors[m.id]
        state.downloads[m.id] = { downloaded: 0, total: m.size }
        renderCatalog()
        await invoke('download_model', { id: m.id })
      }
    }
    if (state.errors[m.id]) {
      const err = document.createElement('div')
      err.className = 'small'
      err.style.color = 'var(--error)'
      err.textContent = state.errors[m.id]
      info.append(err)
    }
    row.append(info, button)
    root.append(row)
  }
}

listen('download-progress', ({ payload: p }) => {
  if (p.done) {
    delete state.downloads[p.id]
    if (p.error && p.error !== 'Download canceled') state.errors[p.id] = p.error
    refreshModels()
  } else {
    state.downloads[p.id] = { downloaded: p.downloaded, total: p.total }
    renderCatalog()
  }
})

// --- chat ---
function addBubble(role, text) {
  $('empty')?.remove()
  const div = document.createElement('div')
  div.className = `msg ${role}`
  div.innerHTML = `<div class="who">${role === 'user' ? 'You' : 'Ghost'}</div><details class="thinking" hidden><summary>Reasoning</summary><div class="t"></div></details><div class="c"></div>`
  div.querySelector('.c').textContent = text
  $('chat').append(div)
  div.scrollIntoView({ block: 'end' })
  return div
}

function setStreaming(on) {
  const send = $('send')
  send.textContent = on ? '■' : '↑'
  send.title = on ? 'Stop (Esc)' : 'Send'
  send.classList.toggle('stop', on)
}

async function send(override) {
  const text = (override ?? $('input').value).trim()
  const file = $('model').value
  if (state.streaming) return
  if (!text) return
  if (!file) { $('models-panel').hidden = false; return }
  if (override == null) $('input').value = ''
  state.messages.push({ role: 'user', content: text })
  addBubble('user', text)
  const bubble = addBubble('assistant', '')
  bubble.querySelector('.c').classList.add('cursor')
  const requestId = crypto.randomUUID()
  state.streaming = { requestId, bubble, content: '', thinking: '', started: performance.now(), first: null }
  setStreaming(true)
  $('stats').textContent = 'Thinking…'
  const system = { role: 'system', content: 'You are Ghost AI, a concise real-time assistant for meetings and interviews. Answer briefly and directly.' }
  try {
    await invoke('chat', { requestId, file, messages: [system, ...state.messages], think: $('think').checked, nCtx: 8192 })
  } catch (err) {
    finish({ type: 'error', message: String(err) })
  }
}

function finish(event) {
  const s = state.streaming
  if (!s) return
  const c = s.bubble.querySelector('.c')
  c.classList.remove('cursor')
  if (event.type === 'error') {
    s.bubble.classList.add('error')
    c.textContent = event.message
    state.messages.pop()
  } else {
    state.messages.push({ role: 'assistant', content: s.content })
    const st = event.stats
    const tps = (n, ms) => ms ? (n * 1000 / ms).toFixed(1) : '–'
    const parts = []
    if (st.load_ms != null) parts.push(`load ${(st.load_ms / 1000).toFixed(1)}s`)
    if (s.first != null) parts.push(`first text ${((s.first - s.started) / 1000).toFixed(1)}s`)
    parts.push(`prompt ${st.prompt_tokens} tok (${st.cached_tokens} cached)`)
    parts.push(`${st.generated_tokens} tok at ${tps(st.generated_tokens, st.generate_ms)} tok/s`)
    if (st.rss_mb) parts.push(`app memory ${st.rss_mb} MB`)
    if (st.finish === 'abort') parts.push('stopped')
    if (st.finish === 'length') parts.push('cut off: window full')
    $('stats').textContent = parts.join(' · ')
  }
  state.streaming = null
  setStreaming(false)
  $('input').focus()
}

listen('chat-event', ({ payload }) => {
  const s = state.streaming
  if (!s || payload.requestId !== s.requestId) return
  const e = payload.event
  if (e.type === 'loading') $('stats').textContent = 'Loading the model…'
  else if (e.type === 'thinking' || e.type === 'content') {
    s.first ??= performance.now()
    if (e.type === 'thinking') {
      s.thinking += e.text
      const d = s.bubble.querySelector('details')
      d.hidden = false
      d.querySelector('.t').textContent = s.thinking
    } else {
      s.content += e.text
      s.bubble.querySelector('.c').textContent = s.content
    }
    $('stats').textContent = 'Generating…'
    s.bubble.scrollIntoView({ block: 'end' })
  } else if (e.type === 'done' || e.type === 'error') finish(e)
})

$('form').addEventListener('submit', e => {
  e.preventDefault()
  if (state.streaming) invoke('stop')
  else send()
})
$('input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!state.streaming) send() }
})
document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.streaming) invoke('stop') })
$('models-btn').onclick = () => { $('models-panel').hidden = !$('models-panel').hidden }

// --- listening: system audio / microphone → Whisper (in-process) ---
const listening = { on: false, segments: [], suggestedUpTo: 0, whisper: { catalog: [], installed: [], downloading: {} } }
const SPEAKER = { mic: 'You', system: 'Other' }

async function refreshWhisper() {
  const list = await invoke('whisper_models')
  listening.whisper.catalog = list.catalog
  listening.whisper.installed = list.installed
  for (const f of list.downloading) listening.whisper.downloading[f] ??= 0
  const select = $('whisper')
  const previous = select.value || list.installed[0] || 'ggml-base.bin'
  select.innerHTML = ''
  for (const m of list.catalog) {
    const opt = document.createElement('option')
    opt.value = m.file
    opt.textContent = `${m.label}${list.installed.includes(m.file) ? '' : ' · ' + fmtBytes(m.size)}`
    select.append(opt)
  }
  select.value = previous
  renderWhisper()
}

function renderWhisper() {
  const file = $('whisper').value
  const installed = listening.whisper.installed.includes(file)
  const pct = listening.whisper.downloading[file]
  $('whisper-dl').hidden = installed
  $('whisper-dl').disabled = pct != null
  $('whisper-dl').textContent = pct != null ? `${pct}%` : 'Download'
  $('rec').disabled = !installed && !listening.on
  $('rec').textContent = listening.on ? 'Stop' : 'Start'
  $('rec').classList.toggle('on', listening.on)
  $('source').disabled = $('language').disabled = $('whisper').disabled = listening.on
}

listen('whisper-progress', ({ payload: p }) => {
  if (p.done) {
    delete listening.whisper.downloading[p.id]
    $('whisper-progress').hidden = !p.error
    $('whisper-progress').textContent = p.error || ''
    refreshWhisper()
  } else {
    listening.whisper.downloading[p.id] = p.total ? Math.floor(p.downloaded * 100 / p.total) : 0
    renderWhisper()
  }
})

function renderTranscript() {
  const box = $('transcript')
  if (!listening.segments.length) return
  box.classList.remove('muted')
  box.innerHTML = ''
  for (const seg of listening.segments) {
    const div = document.createElement('div')
    div.className = 'seg'
    div.innerHTML = '<b></b> <span></span><span class="meta"></span>'
    div.querySelector('b').textContent = SPEAKER[seg.channel] + ':'
    div.querySelector('span').textContent = seg.text
    div.querySelector('.meta').textContent = `${(seg.transcribe_ms / 1000).toFixed(1)}s for ${(seg.audio_ms / 1000).toFixed(1)}s`
    box.append(div)
  }
  box.scrollTop = box.scrollHeight
  $('suggest').disabled = $('clear-transcript').disabled = false
}

const transcriptText = segs => segs.map(s => `${SPEAKER[s.channel]}: ${s.text}`).join('\n')

listen('listen-event', ({ payload: e }) => {
  if (e.type === 'level') {
    const bar = $(e.channel === 'mic' ? 'lvl-mic' : 'lvl-system')
    bar.style.width = Math.min(100, Math.sqrt(e.rms) * 300) + '%'
    bar.classList.toggle('speaking', e.speaking)
  } else if (e.type === 'loading') $('listen-status').textContent = 'Loading Whisper…'
  else if (e.type === 'listening') $('listen-status').textContent = `Listening · Whisper ${e.model} loaded in ${e.load_ms} ms`
  else if (e.type === 'segment') {
    listening.segments.push(e)
    renderTranscript()
  } else if (e.type === 'error') {
    listening.lastError = e.message
    $('listen-status').textContent = e.message
  } else if (e.type === 'stopped') {
    listening.on = false
    for (const id of ['lvl-mic', 'lvl-system']) $(id).style.width = '0'
    $('listen-status').textContent = listening.lastError || 'Stopped'
    renderWhisper()
  }
})

$('rec').onclick = async () => {
  if (listening.on) {
    $('listen-status').textContent = 'Finishing the last phrase…'
    await invoke('stop_listening')
    return
  }
  $('listen-status').textContent = 'Starting…'
  listening.lastError = null
  try {
    await invoke('start_listening', { source: $('source').value, language: $('language').value, whisper: $('whisper').value })
    listening.on = true
  } catch (err) {
    $('listen-status').textContent = String(err)
  }
  renderWhisper()
}
$('whisper').onchange = renderWhisper
$('whisper-dl').onclick = async () => {
  const file = $('whisper').value
  listening.whisper.downloading[file] = 0
  renderWhisper()
  await invoke('download_whisper', { file })
}
$('suggest').onclick = () => {
  if (state.streaming) return
  const recent = listening.segments.slice(Math.max(listening.suggestedUpTo, listening.segments.length - 12))
  if (!recent.length) return
  listening.suggestedUpTo = listening.segments.length
  send(`Conversation so far:\n${transcriptText(recent)}\n\nSuggest a short reply I could give now.`)
}
$('clear-transcript').onclick = () => {
  listening.segments = []
  listening.suggestedUpTo = 0
  $('transcript').classList.add('muted')
  $('transcript').textContent = 'The transcript appears here. Speech is transcribed on this computer.'
  $('suggest').disabled = $('clear-transcript').disabled = true
}
$('listen-btn').onclick = () => {
  $('listen-panel').hidden = !$('listen-panel').hidden
  if (!$('listen-panel').hidden) refreshWhisper()
}

async function showInfo() {
  const info = await invoke('app_info')
  $('subtitle').textContent = `Tauri prototype · Gemma 4 in-process · ${info.gpu}`
}
refreshModels().then(showInfo)
refreshWhisper()
