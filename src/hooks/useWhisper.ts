import { useState, useEffect, useCallback, useRef } from 'react'
import { DEFAULT_TRANSCRIPTION_LANGUAGE, DEFAULT_WHISPER_MODEL } from '../lib/whisper'

// 'missing': the selected model isn't downloaded; only downloadModel() (a
// user's click) fetches it
type WhisperStatus = 'idle' | 'loading' | 'ready' | 'error' | 'missing'

interface UseWhisperReturn {
  status: WhisperStatus
  progress: number
  progressMessage: string
  error: string | null
  // Model the main process has loaded (null until known)
  loadedModel: string | null
  // Ready (or missing), but for a different model than the one requested — call loadModel()
  needsReload: boolean
  // Loads the model if it is already downloaded; never touches the network
  loadModel: () => Promise<void>
  // Downloads (from huggingface.co) and loads it: only on the user's request
  downloadModel: () => Promise<void>
  transcribe: (audio: Float32Array) => Promise<string>
}

/**
 * useWhisper - the selected Whisper model (`model`, an id from WHISPER_MODELS):
 * download/load status and progress. A model that isn't downloaded yet stays
 * 'missing' until the user clicks Download (downloadModel). The app transcribes in Rust
 * (whisper.cpp, see useNativeAudioGraph); `transcribe` serves a ghostAPI
 * without nativeAudio. All inference is 100% local.
 */
export function useWhisper(
  model: string = DEFAULT_WHISPER_MODEL,
  language: string = DEFAULT_TRANSCRIPTION_LANGUAGE,
): UseWhisperReturn {
  const [status, setStatus] = useState<WhisperStatus>('idle')
  const [progress, setProgress] = useState(0)
  const [progressMessage, setProgressMessage] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loadedModel, setLoadedModel] = useState<string | null>(null)
  // The model last reported as not downloaded
  const [missingModel, setMissingModel] = useState<string | null>(null)
  const loadingRef = useRef(false)
  // Read at call time so a language change applies to the next segment
  const languageRef = useRef(language)
  languageRef.current = language

  // Listen for progress events from main process
  useEffect(() => {
    const cleanup = window.ghostAPI.onWhisperProgress((data) => {
      if (data.status === 'download') {
        setStatus('loading')
        setProgress(data.progress)
        setProgressMessage(data.message)
      } else if (data.status === 'ready') {
        setStatus('ready')
        setProgress(100)
        setProgressMessage(data.message)
        if (data.model) setLoadedModel(data.model)
      } else if (data.status === 'error') {
        setStatus('error')
        setError(data.message)
        setProgressMessage('')
      } else if (data.status === 'missing') {
        setStatus('missing')
        setProgressMessage('')
        if (data.model) setMissingModel(data.model)
      }
    })

    // Check current status on mount
    window.ghostAPI.whisperStatus().then((res) => {
      if (res.status === 'ready') {
        setStatus('ready')
        setProgress(100)
        if (res.model) setLoadedModel(res.model)
      } else if (res.status === 'loading') {
        setStatus('loading')
      } else if (res.status === 'missing') {
        setStatus('missing')
        if (res.model) setMissingModel(res.model)
      } else if (res.status === 'error') {
        setStatus('error')
        setError(res.error || 'Unknown error')
      }
    })

    return cleanup
  }, [])

  // An unknown loaded model (older main process) is treated as up to date.
  const needsReload =
    (status === 'ready' && loadedModel !== null && loadedModel !== model) ||
    (status === 'missing' && missingModel !== null && missingModel !== model)

  const load = useCallback(async (allowDownload: boolean) => {
    if ((status === 'ready' && !needsReload) || loadingRef.current) return

    loadingRef.current = true
    setStatus('loading')
    setProgress(0)
    setError(null)
    setProgressMessage('Initializing Whisper...')

    try {
      const result = await window.ghostAPI.whisperLoad(model, allowDownload)
      if (result.status === 'missing') {
        setStatus('missing')
        setMissingModel(result.model ?? model)
        setProgressMessage('')
      } else if (result.status === 'ready') {
        setStatus('ready')
        setProgress(100)
        setProgressMessage('Whisper ready')
        setLoadedModel(result.model ?? model)
      } else if (result.status === 'error') {
        setStatus('error')
        setError(result.error || 'Failed to load')
      }
    } catch (err: any) {
      setStatus('error')
      setError(err.message || 'Failed to load Whisper')
    } finally {
      loadingRef.current = false
    }
  }, [status, needsReload, model])

  const loadModel = useCallback(() => load(false), [load])
  const downloadModel = useCallback(() => load(true), [load])

  const transcribe = useCallback(async (audio: Float32Array): Promise<string> => {
    if (status !== 'ready') {
      throw new Error('Whisper not loaded. Call loadModel() first.')
    }

    if (audio.length === 0) return ''

    // Send audio as ArrayBuffer over IPC
    const result = await window.ghostAPI.whisperTranscribe(audio.buffer as ArrayBuffer, languageRef.current)

    if (!result.success) {
      throw new Error(result.error || 'Transcription failed')
    }

    return result.text || ''
  }, [status])

  return { status, progress, progressMessage, error, loadedModel, needsReload, loadModel, downloadModel, transcribe }
}
