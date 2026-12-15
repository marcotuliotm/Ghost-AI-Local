import { useState, useCallback, useEffect } from 'react'

// Cosine-similarity threshold when the setting is missing (wavlm-base-plus-sv
// was tuned around 0.86): lower merges speakers, higher splits one person
export const DEFAULT_SPEAKER_THRESHOLD = 0.85

// 'missing': not downloaded; only loadEmbed(true) (a user's click) fetches it
type EmbedStatus = 'idle' | 'loading' | 'ready' | 'error' | 'missing'

/**
 * Speakers mode (hybrid diarization): the mic channel is "You"; system-audio
 * phrases are fingerprinted by the local speaker model and clustered into
 * A/B/C, all in Rust (diarize.rs) — phrases arrive labeled. Falls back to
 * "Other" when the model isn't ready. This hook owns the switch, the model's
 * download/load state, and keeps Rust in step with the switch and the
 * threshold (Settings changes apply to the next phrase).
 */
export function useDiarization(speakerThreshold: number | undefined) {
  const [enabled, setEnabled] = useState(false)
  const [embedStatus, setEmbedStatus] = useState<EmbedStatus>('idle')
  const [embedProgress, setEmbedProgress] = useState(0)
  const threshold = speakerThreshold ?? DEFAULT_SPEAKER_THRESHOLD

  // Rust labels the phrases: tell it whether Speakers is on, and how strict
  useEffect(() => {
    window.ghostAPI.nativeAudio.setSpeakers(enabled, threshold).catch(() => {})
  }, [enabled, threshold])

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

  // Two labels are one person (the user gave them the same name)
  const merge = useCallback((from: string, to: string) => {
    window.ghostAPI.nativeAudio.mergeSpeakers(from, to).catch(() => {})
  }, [])

  return { enabled, setEnabled, embedStatus, embedProgress, loadEmbed, merge }
}
