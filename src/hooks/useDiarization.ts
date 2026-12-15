import { useState, useRef, useCallback, useEffect } from 'react'
import { DEFAULT_SPEAKER_THRESHOLD, SpeakerClusterer } from '../lib/diarization'
import type { Channel } from './useTranscriptionQueue'

// 'missing': not downloaded; only loadEmbed(true) (a user's click) fetches it
type EmbedStatus = 'idle' | 'loading' | 'ready' | 'error' | 'missing'

/**
 * Speakers mode (hybrid diarization): the mic channel is "You"; system-audio
 * segments are fingerprinted by the local speaker-embedding model (main
 * process) and clustered into A/B/C. Falls back to "Other" when the model
 * isn't ready. The threshold is read live, so Settings changes apply to the
 * next segment.
 */
export function useDiarization(speakerThreshold: number | undefined) {
  const [enabled, setEnabled] = useState(false)
  const [embedStatus, setEmbedStatus] = useState<EmbedStatus>('idle')
  const [embedProgress, setEmbedProgress] = useState(0)
  const clustererRef = useRef(new SpeakerClusterer())
  // Read inside the transcription queue, outside React's render cycle
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const embedReadyRef = useRef(false)
  embedReadyRef.current = embedStatus === 'ready'
  const thresholdRef = useRef(speakerThreshold ?? DEFAULT_SPEAKER_THRESHOLD)
  thresholdRef.current = speakerThreshold ?? DEFAULT_SPEAKER_THRESHOLD

  // Speaker-embedding model: listen for load progress
  useEffect(() => {
    return window.ghostAPI.onEmbedProgress((data) => {
      if (data.status === 'download') {
        setEmbedStatus('loading')
        setEmbedProgress(data.progress)
      } else if (data.status === 'ready') {
        setEmbedStatus('ready')
        setEmbedProgress(100)
      } else if (data.status === 'error') {
        setEmbedStatus('error')
      }
    })
  }, [])

  // `allowDownload` only from a click on Download / Retry
  const loadEmbed = useCallback(async (allowDownload = false) => {
    if (embedStatus === 'ready' || embedStatus === 'loading') return
    setEmbedStatus('loading')
    setEmbedProgress(0)
    try {
      const r = await window.ghostAPI.embedLoad(allowDownload)
      if (r.status === 'ready') setEmbedStatus('ready')
      else if (r.status === 'missing') setEmbedStatus('missing')
      else if (r.status === 'error') setEmbedStatus('error')
    } catch {
      setEmbedStatus('error')
    }
  }, [embedStatus])

  // When diarization is turned on, load the speaker-embedding model if it is
  // already downloaded (a missing one waits for the user's Download)
  useEffect(() => {
    if (enabled && embedStatus === 'idle') loadEmbed()
  }, [enabled, embedStatus, loadEmbed])

  // Speaker label for a transcribed segment ('' when Speakers is off).
  // `audio16k` is the segment resampled to 16 kHz; `precomputed` is the
  // embedding the native pipeline (Tauri) sent with an already transcribed
  // segment, which carries no audio.
  const labelFor = useCallback(async (channel: Channel, audio16k: Float32Array, precomputed?: number[]): Promise<string> => {
    if (!enabledRef.current) return ''
    if (channel === 'mic') return 'You'
    let embedding: number[] | null = precomputed ?? null
    if (!embedding && embedReadyRef.current && audio16k.length > 0) {
      try {
        const res = await window.ghostAPI.embedSpeaker(audio16k.buffer as ArrayBuffer)
        if (res.success && res.embedding) embedding = res.embedding
      } catch { /* ignore embedding failures */ }
    }
    return clustererRef.current.assign(embedding, thresholdRef.current)
  }, [])

  const reset = useCallback(() => clustererRef.current.reset(), [])
  // Two labels are one person (the user gave them the same name)
  const merge = useCallback((from: string, to: string) => clustererRef.current.merge(from, to), [])

  return { enabled, setEnabled, embedStatus, embedProgress, loadEmbed, labelFor, reset, merge }
}
