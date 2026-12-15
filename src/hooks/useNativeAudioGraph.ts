import { useState, useRef, useCallback, useEffect } from 'react'
import type { NativeAudioAPI, NativeAudioEvent } from '../types'
import type { AudioSource, CaptureStatus } from './useAudioGraph'
import type { QueuedSegment } from './useTranscriptionQueue'

interface NativeAudioGraphOptions {
  onSegment: (segment: QueuedSegment) => void
  // Max segment length; applies from the next recording
  maxSegmentSeconds: number
  // WHISPER_MODELS id and TRANSCRIPTION_LANGUAGES id, read when a recording starts
  whisperModel: string
  language: string
}

// The level meter shows RMS on the 0-1 scale the Web Audio analyser used
export function levelFromRms(rms: number): number {
  return Math.min(1, Math.sqrt(Math.max(0, rms)) * 2)
}

export const MIC_PERMISSION_DENIED =
  'Microphone permission denied. Allow Ghost AI in System Settings > Privacy & Security > Microphone, then try again.'

// macOS doesn't fail a capture without the Microphone permission — it
// delivers silence — so ask first (the prompt shows the first time).
async function micAllowed(): Promise<boolean> {
  try {
    return (await window.ghostAPI.requestMicPermission()).granted !== false
  } catch {
    // The query itself failed; let the capture decide
    return true
  }
}

/**
 * useAudioGraph's counterpart on Tauri: the app process captures the mic /
 * system audio (ScreenCaptureKit), cuts phrases and transcribes them with
 * Whisper, so segments arrive here as text. Same return shape as
 * useAudioGraph, so AudioCapture's queue, echo filter, Questions and Auto
 * modes work unchanged.
 */
export function useNativeAudioGraph(api: NativeAudioAPI, { onSegment, maxSegmentSeconds, whisperModel, language }: NativeAudioGraphOptions) {
  const [status, setStatus] = useState<CaptureStatus>('idle')
  const [errorMsg, setErrorMsg] = useState('')
  const [audioLevel, setAudioLevel] = useState(0)
  const [duration, setDuration] = useState(0)

  const onSegmentRef = useRef(onSegment)
  onSegmentRef.current = onSegment
  const optsRef = useRef({ maxSegmentSeconds, whisperModel, language })
  optsRef.current = { maxSegmentSeconds, whisperModel, language }
  const durationRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const levelsRef = useRef<Record<string, number>>({})

  const stopTimer = () => {
    if (durationRef.current) clearInterval(durationRef.current)
    durationRef.current = null
  }

  useEffect(() => api.onEvent((e: NativeAudioEvent) => {
    switch (e.type) {
      case 'segment':
        onSegmentRef.current({
          channel: e.channel,
          audio: new Float32Array(0),
          sampleRate: 16000,
          endedAt: e.ended_at || Date.now(),
          text: e.text,
          embedding: e.embedding,
        })
        // A failed phrase doesn't stop the recording; the next one clears it
        setErrorMsg('')
        break
      case 'level':
        levelsRef.current[e.channel] = levelFromRms(e.rms)
        setAudioLevel(Math.max(...Object.values(levelsRef.current)))
        break
      case 'error':
        setErrorMsg(e.message)
        break
    }
  }), [api])

  const start = useCallback(async (source: AudioSource, onStarted?: () => void) => {
    setErrorMsg('')
    setStatus('requesting')
    const { maxSegmentSeconds: max, whisperModel: model, language: lang } = optsRef.current
    try {
      if (source !== 'system' && !(await micAllowed())) throw new Error(MIC_PERMISSION_DENIED)
      await api.start({ source, language: lang, model, maxSegmentSeconds: max || 10 })
      levelsRef.current = {}
      setDuration(0)
      setStatus('listening')
      onStarted?.()
      stopTimer()
      durationRef.current = setInterval(() => setDuration(d => d + 1), 1000)
    } catch (err: any) {
      setStatus('error')
      setErrorMsg(typeof err === 'string' ? err : err?.message || String(err))
    }
  }, [api])

  // Resolves once the phrase in progress and the native queue are transcribed
  const stop = useCallback(async () => {
    stopTimer()
    await api.stop()
  }, [api])

  const finish = useCallback(() => {
    setStatus('idle')
    setAudioLevel(0)
    setDuration(0)
  }, [])

  useEffect(() => () => {
    stopTimer()
    void api.stop()
  }, [api])

  // A dropped capture is restarted on the Rust side (main.rs, schedule_restart)
  const streamDied = false
  return { status, errorMsg, setErrorMsg, audioLevel, duration, streamDied, start, stop, finish }
}
