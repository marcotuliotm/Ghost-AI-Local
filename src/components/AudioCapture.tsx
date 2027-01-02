import { useState, useRef, useCallback, useEffect, useMemo } from 'react'
import { useWhisper } from '../hooks/useWhisper'
import { permissionForError, useNativeAudioGraph, type AudioSource, type NativeSegment, type RecordingInfo } from '../hooks/useNativeAudioGraph'
import { useDiarization } from '../hooks/useDiarization'
import { useAutoSend } from '../hooks/useAutoSend'
import { useConfirmClick } from '../hooks/useConfirmClick'
import {
  appendToSegments,
  displaySpeaker,
  formatDuration,
  formatSegments,
  mergeSpeakers,
  mergeTarget,
  removeTrailingText,
  transcriptSpeakers,
  type SpeakerNames,
  type TranscriptSegment,
} from '../lib/transcript'
import { transcriptTail } from '../lib/context'
import { DEFAULT_TRANSCRIPTION_LANGUAGE, DEFAULT_WHISPER_MODEL, formatModelSize, isTranscriptionLanguage, languageLabel, WHISPER_MODELS } from '../lib/whisper'
import { fileStamp, suggestFilename } from '../lib/filename'

interface AudioCaptureProps {
  // Return false to signal the text was not consumed (Auto mode will retry it).
  // `manual`: the user clicked Suggest reply (not Auto or Questions).
  onTranscription: (text: string, manual?: boolean) => boolean | void
  // The parent sends the transcript itself as context
  onSummarize: () => void
  onSummarizePT: () => void
  // Generate meeting notes from the transcript (parent builds the request)
  onNotes?: () => void
  // Grammar review of what the user said (the mic phrases only)
  onCoach?: (speech: string) => void
  // Formatted transcript (custom speaker names applied) and its speakers
  onTranscriptChange?: (text: string, speakers: string[]) => void
  // The recording started, stopped or has a problem (shown in compact mode)
  onRecordingChange?: (recording: RecordingInfo) => void
  isConnected: boolean
  // False until persisted settings are loaded, so Whisper doesn't start
  // downloading the default model when another one was saved.
  canLoadWhisper?: boolean
  settings: {
    selectedModel: string
    transcriptionInterval: number
    speakerThreshold: number
    whisperModel?: string
    transcriptionLanguage?: string
  }
}

// Manual "Suggest reply" sends this much of the end of the transcript as the
// excerpt to answer (the full conversation goes along as context).
const SUGGEST_REPLY_TAIL_TOKENS = 300

// After a question fires (Questions mode), ignore new ones for this long: one
// question is often split across two phrases, and back-to-back questions
// would flood the model
export const QUESTION_COOLDOWN_MS = 8000

// Speaker labels that can be renamed ("You" is the user, '' is unlabeled)
const isRenamable = (label: string) => label !== '' && label !== 'You'

// Visual style per speaker label
function speakerChipClass(label: string): string {
  switch (label) {
    case 'You': return 'bg-ghost-accent/20 text-ghost-accent'
    case 'A': return 'bg-green-500/20 text-green-700 dark:text-green-300'
    case 'B': return 'bg-purple-500/20 text-purple-700 dark:text-purple-300'
    case 'C': return 'bg-orange-500/20 text-orange-700 dark:text-orange-300'
    case 'D': return 'bg-pink-500/20 text-pink-700 dark:text-pink-300'
    default: return 'bg-ghost-fill-strong text-ghost-text-muted'
  }
}

/**
 * AudioCapture - 100% local audio transcription with speaker separation.
 *
 * Sources:
 * - Mic: your microphone (labeled "You")
 * - System: desktop audio (meetings/videos) — diarized into Speaker A/B/C
 * - Both: mic + system, captured on separate channels (mic echo of the
 *   speakers is filtered out)
 *
 * Pieces: the app process captures, cuts phrases, transcribes them (Whisper)
 * and labels them (You / A / B / C, mic echo, questions) in Rust;
 * useNativeAudioGraph delivers them and this component keeps the transcript.
 * useWhisper and useDiarization handle the models; useAutoSend and the
 * Questions mode send excerpts to the parent for reply suggestions.
 */

export function AudioCapture({ onTranscription, onSummarize, onSummarizePT, onNotes, onCoach, onTranscriptChange, onRecordingChange, isConnected, canLoadWhisper = true, settings }: AudioCaptureProps) {
  const [audioSource, setAudioSource] = useState<AudioSource>('system')
  const [segments, setSegments] = useState<TranscriptSegment[]>([])
  const [speakerNames, setSpeakerNames] = useState<SpeakerNames>({})
  // Speaker label being renamed, the segment whose chip was clicked (only that
  // one turns into the input) and the draft name
  const [renaming, setRenaming] = useState<{ label: string; index: number; draft: string } | null>(null)
  const [questionsMode, setQuestionsMode] = useState(false)
  const [isSavingTranscript, setIsSavingTranscript] = useState(false)
  // After Stop, offer to turn the transcript into meeting notes
  const [offerNotes, setOfferNotes] = useState(false)

  // Read when a phrase arrives (outside the render cycle)
  const segmentsRef = useRef<TranscriptSegment[]>([])
  const namesRef = useRef<SpeakerNames>({})
  namesRef.current = speakerNames
  const lastTranscriptRef = useRef('')
  const onTranscriptionRef = useRef(onTranscription)
  onTranscriptionRef.current = onTranscription
  const questionsRef = useRef(questionsMode)
  questionsRef.current = questionsMode
  const lastQuestionAtRef = useRef(0)
  // Speaker of the last mic text appended (Rust may retract it as an echo)
  const lastMicSpeakerRef = useRef<string | null>(null)
  // What the user said: the mic phrases, whatever their label (Speakers off
  // leaves them unlabeled). The Coach reviews only these.
  const [mySpeech, setMySpeech] = useState<string[]>([])
  const transcriptScrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  const {
    status: whisperStatus, progress, progressMessage, error: whisperError, needsReload, loadModel, downloadModel,
  } = useWhisper(settings.whisperModel)
  const diarization = useDiarization(settings.speakerThreshold)
  const { enabled: diarize, setEnabled: setDiarize, embedStatus, embedProgress, loadEmbed, merge: mergeSpeaker } = diarization

  // Derived plain-text transcript (speaker names applied) for consumers
  const transcriptText = useMemo(() => formatSegments(segments, speakerNames), [segments, speakerNames])
  const speakers = useMemo(() => transcriptSpeakers(segments, speakerNames), [segments, speakerNames])

  // Update the transcript synchronously in refs too, so new phrases (and Auto)
  // see the latest text before React re-renders.
  const updateSegments = useCallback((fn: (segs: TranscriptSegment[]) => TranscriptSegment[]) => {
    const next = fn(segmentsRef.current)
    if (next === segmentsRef.current) return
    segmentsRef.current = next
    lastTranscriptRef.current = formatSegments(next, namesRef.current)
    setSegments(next)
  }, [])

  // A phrase from Rust: already transcribed, labeled and echo-checked
  const handleSegment = useCallback((e: NativeSegment) => {
    const text = e.text.trim()
    if (!text) return
    // Both mode: the mic text shown just before was this phrase's echo
    const micSpeaker = lastMicSpeakerRef.current
    if (e.retract && micSpeaker !== null) {
      const retract = e.retract
      updateSegments(segs => removeTrailingText(segs, micSpeaker, retract))
      setMySpeech(lines => (lines.length > 0 && lines[lines.length - 1] === retract.trim() ? lines.slice(0, -1) : lines))
    }
    const speaker = e.speaker ?? ''
    updateSegments(segs => appendToSegments(segs, speaker, text))
    lastMicSpeakerRef.current = e.channel === 'mic' ? speaker : null
    if (e.channel === 'mic') setMySpeech(lines => [...lines, text])

    // Questions mode: answer as soon as the other side asks something
    const now = Date.now()
    if (e.question && questionsRef.current && now - lastQuestionAtRef.current >= QUESTION_COOLDOWN_MS) {
      const label = speaker ? `${displaySpeaker(speaker, namesRef.current)}: ` : ''
      if (onTranscriptionRef.current(`${label}${text}`) !== false) {
        lastQuestionAtRef.current = now
        // Auto shouldn't send the same question again
        markAutoSentRef.current(lastTranscriptRef.current)
      }
    }
  }, [updateSegments])

  const graph = useNativeAudioGraph(window.ghostAPI.nativeAudio, {
    onSegment: handleSegment,
    maxSegmentSeconds: settings.transcriptionInterval,
    whisperModel: settings.whisperModel ?? DEFAULT_WHISPER_MODEL,
    language: settings.transcriptionLanguage ?? DEFAULT_TRANSCRIPTION_LANGUAGE,
  })
  const transcriptionLanguage = settings.transcriptionLanguage ?? DEFAULT_TRANSCRIPTION_LANGUAGE
  const { status, errorMsg, setErrorMsg, audioLevel, duration, otherLanguage } = graph

  const autoSend = useAutoSend(status === 'listening', () => lastTranscriptRef.current, delta => onTranscriptionRef.current(delta))
  const { enabled: autoSendOn, setEnabled: setAutoSend, intervalSec: autoSendInterval, changeInterval, markSent: markAutoSent } = autoSend
  const markAutoSentRef = useRef(markAutoSent)
  markAutoSentRef.current = markAutoSent

  // A model switch can't happen mid-recording: the pipeline in use would be
  // disposed. It is applied once capture stops.
  const isCapturing = status === 'listening' || status === 'requesting'

  // Load Whisper on mount, and reload when the model is changed in Settings
  // (never downloads: a missing model waits for the Download button)
  useEffect(() => {
    if (!canLoadWhisper) return
    if (whisperStatus === 'idle' || (needsReload && !isCapturing)) {
      loadModel()
    }
  }, [canLoadWhisper, whisperStatus, needsReload, isCapturing, loadModel])

  // Notify parent when the transcript (or a speaker name) changes
  useEffect(() => {
    lastTranscriptRef.current = transcriptText
    onTranscriptChange?.(transcriptText, speakers)
  }, [transcriptText, speakers, onTranscriptChange])

  // Auto-scroll the transcript box to the bottom as new text arrives,
  // unless the user has scrolled up to read earlier content.
  useEffect(() => {
    const el = transcriptScrollRef.current
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [segments])

  // Track whether the user is near the bottom so we know to keep following
  const handleTranscriptScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16
  }, [])

  // `native`: also tell Rust (Clear); a new recording resets it there itself
  const resetTranscript = useCallback((native = true) => {
    updateSegments(() => [])
    lastTranscriptRef.current = ''
    setSpeakerNames({})
    setRenaming(null)
    lastMicSpeakerRef.current = null
    setMySpeech([])
    if (native) window.ghostAPI.nativeAudio.reset().catch(() => {})
  }, [updateSegments])

  const startCapture = useCallback(async () => {
    if (whisperStatus !== 'ready') {
      setErrorMsg('Whisper still loading. Please wait...')
      return
    }
    await graph.start(audioSource, () => {
      setOfferNotes(false)
      resetTranscript(false)
    })
  }, [whisperStatus, audioSource, graph.start, resetTranscript, setErrorMsg])

  // Another source is a way out of an error (no Screen Recording: use the
  // mic), so the old source's message goes away with it
  const handleSource = useCallback((source: AudioSource) => {
    setAudioSource(source)
    if (status === 'error' && source !== audioSource) {
      setErrorMsg('')
      graph.finish()
    }
  }, [status, audioSource, setErrorMsg, graph.finish])

  const handleStop = useCallback(async () => {
    // Resolves once Rust transcribed the phrase in progress and its queue
    await graph.stop()
    graph.finish()
    if (lastTranscriptRef.current.trim()) setOfferNotes(true)
  }, [graph.stop, graph.finish])

  // Manual Suggest reply answers the most recent part of the conversation
  const handleSendTranscript = useCallback(() => {
    if (!transcriptText.trim()) return
    onTranscription(transcriptTail(transcriptText, SUGGEST_REPLY_TAIL_TOKENS), true)
  }, [transcriptText, onTranscription])

  const handleSummarizeTranscript = useCallback(() => {
    if (!transcriptText.trim()) return
    onSummarize()
  }, [transcriptText, onSummarize])

  const handleSummarizePTTranscript = useCallback(() => {
    if (!transcriptText.trim()) return
    onSummarizePT()
  }, [transcriptText, onSummarizePT])

  const handleNotes = useCallback(() => {
    if (!transcriptText.trim() || !onNotes) return
    setOfferNotes(false)
    onNotes()
  }, [transcriptText, onNotes])

  const handleCoach = useCallback(() => {
    if (mySpeech.length === 0 || !onCoach) return
    onCoach(mySpeech.join('\n'))
  }, [mySpeech, onCoach])

  // The transcript can't be recovered once cleared, and a new recording starts
  // from an empty one: second click confirms both
  const { isArmed, confirm, cancel } = useConfirmClick()
  const clearArmed = isArmed('transcript')
  const recordArmed = isArmed('record') && segments.length > 0 && !isCapturing
  const handleRecord = useCallback(() => {
    if (segmentsRef.current.length > 0) return confirm('record', startCapture)
    return startCapture()
  }, [confirm, startCapture])
  const handleClearTranscript = useCallback(() => {
    setOfferNotes(false)
    resetTranscript()
  }, [resetTranscript])

  // Rename a speaker (A → "Maria"); an empty name restores the label. A name
  // that another speaker already has (or their letter) merges the two: one
  // person the voice clustering split in two.
  const commitRename = useCallback(() => {
    if (!renaming) return
    const name = renaming.draft.trim().replace(/[:\n]/g, ' ').trim().slice(0, 40)
    const target = mergeTarget(segmentsRef.current, namesRef.current, renaming.label, name)
    if (target) {
      const from = renaming.label
      updateSegments(segs => mergeSpeakers(segs, from, target))
      mergeSpeaker(from, target)
      setSpeakerNames(prev => {
        const next = { ...prev }
        delete next[from]
        return next
      })
      setRenaming(null)
      return
    }
    setSpeakerNames(prev => {
      const next = { ...prev }
      if (name && name !== renaming.label) next[renaming.label] = name
      else delete next[renaming.label]
      return next
    })
    setRenaming(null)
  }, [renaming, updateSegments, mergeSpeaker])

  const handleSaveTranscript = useCallback(async () => {
    if (!transcriptText.trim() || isSavingTranscript) return

    setIsSavingTranscript(true)
    try {
      const now = new Date()
      const { date: dateStr, time: timeStr } = fileStamp(now)

      const content = `Audio Transcription\nDate: ${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} ${timeStr}\nSource: ${audioSource === 'mic' ? 'Microphone' : audioSource === 'system' ? 'System Audio' : 'Mic + System'}\n\n${'='.repeat(50)}\n\n${transcriptText.trim()}\n`

      let suggestedName = `transcription_${dateStr}_${timeStr}`
      if (isConnected) {
        const aiName = await suggestFilename(settings, transcriptText.trim().slice(0, 500), 'transcription')
        if (aiName) suggestedName = `transcript_${aiName}_${dateStr}`
      }

      await window.ghostAPI.saveConversation({
        content,
        suggestedName: `${suggestedName}.txt`,
        format: 'txt',
      })
    } finally {
      setIsSavingTranscript(false)
    }
  }, [transcriptText, audioSource, isConnected, settings, isSavingTranscript])

  const whisperReady = whisperStatus === 'ready'
  const whisperModelInfo = WHISPER_MODELS.find(m => m.id === settings.whisperModel)
  const whisperLoading = whisperStatus === 'loading'
  const hasTranscript = segments.length > 0
  // A recording can start (a failed one can be tried again)
  const notRecording = status === 'idle' || status === 'error'
  const captureError = status === 'error' || status === 'listening' ? errorMsg : ''
  const [startedAt, setStartedAt] = useState<number | null>(null)
  useEffect(() => setStartedAt(status === 'listening' ? Date.now() : null), [status])
  useEffect(() => {
    onRecordingChange?.({ startedAt, error: captureError })
  }, [startedAt, captureError, onRecordingChange])
  const missingPermission = permissionForError(captureError)
  const hearsOtherSide = audioSource !== 'mic'

  const sourceLabels: Record<AudioSource, string> = {
    mic: 'Mic',
    system: 'System',
    both: 'Both',
  }

  const sourceIcons: Record<AudioSource, string> = {
    mic: 'Your microphone',
    system: 'Audio from meetings/videos',
    both: 'Mic + system together',
  }

  return (
    <div className="space-y-1.5">
      {/* Whisper model loading progress */}
      {whisperLoading && (
        <div className="space-y-1 animate-fade-in">
          <div className="flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-ghost-accent animate-pulse" />
            <span className="text-subhead text-ghost-text-muted">{progressMessage}</span>
          </div>
          <div className="w-full bg-ghost-fill rounded-full h-1 overflow-hidden">
            {progress > 0 ? (
              <div
                className="bg-ghost-accent h-1 rounded-full transition-all duration-300"
                style={{ width: `${progress}%` }}
              />
            ) : (
              <div className="bg-ghost-accent h-1 rounded-full w-1/3 animate-indeterminate" />
            )}
          </div>
        </div>
      )}

      {/* Whisper error */}
      {whisperStatus === 'error' && (
        <div className="flex items-center gap-2">
          <span className="text-subhead text-ghost-error-text">Whisper: {whisperError}</span>
          <button onClick={downloadModel} className="text-subhead text-ghost-accent hover:underline">
            Retry
          </button>
        </div>
      )}

      {/* Whisper model not downloaded: only the user's click downloads it */}
      {whisperStatus === 'missing' && (
        <div className="flex items-center gap-2">
          <span className="text-subhead text-ghost-text-muted">
            Speech-to-text model ({formatModelSize(whisperModelInfo?.sizeMB ?? 0)}) isn't downloaded.
          </span>
          <button onClick={downloadModel} className="text-subhead text-ghost-accent hover:underline">
            Download
          </button>
        </div>
      )}

      {/* Model changed in Settings while recording */}
      {needsReload && isCapturing && (
        <div className="text-subhead text-ghost-warning-text">
          The new Whisper model will load when you stop recording.
        </div>
      )}

      {/* Whisper translates and skips sentences when told the wrong language */}
      {otherLanguage && transcriptionLanguage !== 'auto' && transcriptionLanguage !== otherLanguage && (
        <div role="status" className="text-subhead text-ghost-warning-text">
          This sounds like {languageLabel(otherLanguage)}, but transcription is set to {languageLabel(transcriptionLanguage)}, so
          parts will be missing or wrong. In Settings &gt; Transcription, set Language
          to {isTranscriptionLanguage(otherLanguage) ? languageLabel(otherLanguage) : 'Auto-detect'}, then record again.
        </div>
      )}

      {/* Speaker model loading progress */}
      {diarize && embedStatus === 'loading' && (
        <div className="space-y-1 animate-fade-in">
          <div className="flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-ghost-accent animate-pulse" />
            <span className="text-subhead text-ghost-text-muted">Loading speaker model... {embedProgress > 0 ? `${embedProgress}%` : ''}</span>
          </div>
          <div className="w-full bg-ghost-fill rounded-full h-1 overflow-hidden">
            {embedProgress > 0 ? (
              <div className="bg-ghost-accent h-1 rounded-full transition-all duration-300" style={{ width: `${embedProgress}%` }} />
            ) : (
              <div className="bg-ghost-accent h-1 rounded-full w-1/3 animate-indeterminate" />
            )}
          </div>
        </div>
      )}
      {diarize && embedStatus === 'missing' && (
        <div className="flex items-center gap-2">
          <span className="text-subhead text-ghost-text-muted">Speaker model (~400 MB) isn't downloaded. Using You/Other.</span>
          <button onClick={() => loadEmbed(true)} className="text-subhead text-ghost-accent hover:underline">Download</button>
        </div>
      )}
      {diarize && embedStatus === 'error' && (
        <div className="flex items-center gap-2">
          <span className="text-subhead text-ghost-warning-text">Speaker model failed to load. Falling back to You/Other.</span>
          <button onClick={() => loadEmbed(true)} className="text-subhead text-ghost-accent hover:underline">Retry</button>
        </div>
      )}

      {/* Source selector + main controls. Wraps: in a narrow window or with a
          large font the toggles go to a second line instead of off the window */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="audio-controls">
        {/* Audio source toggle (not while recording) — macOS segmented control style */}
        {notRecording && whisperReady && (
          <div className="flex gap-0.5 p-0.5 rounded-full bg-ghost-fill">
            {(['mic', 'system', 'both'] as AudioSource[]).map((src) => (
              <button
                key={src}
                onClick={() => handleSource(src)}
                className={`px-2.5 py-0.5 text-subhead rounded-full transition-all ${
                  audioSource === src
                    ? 'bg-ghost-surface text-ghost-text shadow-sm font-medium'
                    : 'text-ghost-text-muted hover:text-ghost-text'
                }`}
                title={sourceIcons[src]}
              >
                {sourceLabels[src]}
              </button>
            ))}
          </div>
        )}

        {/* Speakers (diarization) toggle */}
        {whisperReady && (notRecording || status === 'listening') && (
          <button
            onClick={() => setDiarize(d => !d)}
            className={`px-1.5 py-0.5 rounded-full text-footnote transition-colors ${
              diarize ? 'bg-ghost-accent/20 text-ghost-accent' : 'bg-ghost-fill text-ghost-text-muted hover:text-ghost-text'
            }`}
            title="Separate speakers (You / A / B / C). Labels the other side of the call by voice."
          >
            Speakers
          </button>
        )}

        {/* Record button */}
        <button
          onClick={status === 'listening' ? handleStop : handleRecord}
          onBlur={cancel}
          disabled={!isConnected || !whisperReady || status === 'requesting'}
          className={`relative p-1.5 rounded-lg transition-all duration-200 ${
            status === 'listening'
              ? 'bg-ghost-error/30 hover:bg-ghost-error/40 ring-2 ring-ghost-error/50'
              : recordArmed
                ? 'bg-ghost-warning/20 hover:bg-ghost-warning/30 ring-1 ring-ghost-warning'
              : status === 'error'
                ? 'bg-ghost-warning/20 hover:bg-ghost-warning/30'
                : whisperReady
                  ? 'bg-ghost-fill hover:bg-ghost-fill-strong'
                  : 'bg-ghost-fill opacity-30'
          } disabled:opacity-30 disabled:cursor-not-allowed`}
          title={
            !whisperReady ? 'Waiting for Whisper...'
              : status === 'listening' ? 'Stop'
              : recordArmed ? 'Click again to replace the transcript'
              : `Transcribe: ${sourceIcons[audioSource]}`
          }
        >
          {status === 'listening' && (
            <div
              className="absolute inset-0 rounded-xl border-2 border-ghost-error/50 transition-transform duration-75"
              style={{
                transform: `scale(${1 + audioLevel * 0.3})`,
                opacity: 0.3 + audioLevel * 0.7,
              }}
            />
          )}
          {audioSource === 'system' ? (
            <svg className={`w-3.5 h-3.5 ${
              status === 'listening' ? 'text-ghost-error-text' : recordArmed ? 'text-ghost-warning-text' : status === 'error' ? 'text-ghost-warning-text' : whisperReady ? 'text-ghost-text-muted' : 'text-ghost-text-muted/30'
            }`} fill={status === 'listening' ? 'currentColor' : 'none'} viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"
              />
            </svg>
          ) : (
            <svg className={`w-3.5 h-3.5 ${
              status === 'listening' ? 'text-ghost-error-text' : recordArmed ? 'text-ghost-warning-text' : status === 'error' ? 'text-ghost-warning-text' : whisperReady ? 'text-ghost-text-muted' : 'text-ghost-text-muted/30'
            }`} fill={status === 'listening' ? 'currentColor' : 'none'} viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
              />
            </svg>
          )}
        </button>

        {/* Status */}
        {status === 'listening' && (
          <>
            <span className="text-subhead text-ghost-error-text font-mono tabular-nums">
              {formatDuration(duration)}
            </span>
            <div className="flex items-end gap-px h-3">
              {[0.15, 0.3, 0.5, 0.7, 0.85].map((t, i) => (
                <div key={i}
                  className={`w-0.5 rounded-full transition-all duration-75 ${audioLevel > t ? 'bg-ghost-error' : 'bg-ghost-fill-strong'}`}
                  style={{ height: `${40 + i * 15}%` }}
                />
              ))}
            </div>
            <span className="text-subhead text-ghost-text-muted">
              {audioSource === 'mic' ? 'Mic' : audioSource === 'system' ? 'System' : 'Mic+System'}
            </span>
          </>
        )}

        {recordArmed && (
          <span className="min-w-0 flex-1 text-subhead text-ghost-warning-text" role="status">
            Click again to replace the transcript
          </span>
        )}

        {status === 'requesting' && (
          <span className="text-subhead text-ghost-text-muted animate-pulse">Requesting access...</span>
        )}

        {status === 'idle' && whisperReady && !recordArmed && (
          <span className="min-w-0 flex-1 text-subhead text-ghost-text-tertiary truncate">
            {sourceIcons[audioSource]}
          </span>
        )}

        {/* Questions + Auto-send toggles and interval control */}
        {status === 'listening' && (
          <div className="ml-auto flex items-center gap-1">
            {hearsOtherSide && (
              <button
                onClick={() => setQuestionsMode(q => !q)}
                className={`px-1.5 py-0.5 rounded-full text-footnote transition-colors ${
                  questionsMode ? 'bg-ghost-accent/20 text-ghost-accent' : 'bg-ghost-fill text-ghost-text-muted'
                }`}
                title="Suggest a reply as soon as the other side asks a question"
              >
                Questions
              </button>
            )}
            <button
              onClick={() => setAutoSend(a => !a)}
              className={`px-1.5 py-0.5 rounded-full text-footnote transition-colors ${
                autoSendOn ? 'bg-ghost-accent/20 text-ghost-accent' : 'bg-ghost-fill text-ghost-text-muted'
              }`}
              title="Automatically send transcription to the model at the configured interval"
            >
              Auto
            </button>
            {autoSendOn && (
              <div className="flex items-center gap-0.5">
                <button
                  onClick={() => changeInterval(-5)}
                  className="w-4 h-4 flex items-center justify-center rounded text-subhead bg-ghost-fill text-ghost-text-muted hover:bg-ghost-fill-strong transition-colors"
                  title="Decrease auto-send interval"
                  aria-label="Decrease auto-send interval"
                >
                  -
                </button>
                <span className="text-footnote text-ghost-text-muted min-w-[1.25rem] px-0.5 text-center" title="Interval between automatic sends to the model (seconds)">
                  {autoSendInterval}s
                </span>
                <button
                  onClick={() => changeInterval(5)}
                  className="w-4 h-4 flex items-center justify-center rounded text-subhead bg-ghost-fill text-ghost-text-muted hover:bg-ghost-fill-strong transition-colors"
                  title="Increase auto-send interval"
                  aria-label="Increase auto-send interval"
                >
                  +
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Capture error: the whole message (it says what to do) on its own line */}
      {captureError && (
        <div className="flex items-start gap-2 animate-fade-in">
          <p role="alert" className="min-w-0 flex-1 break-words text-subhead text-ghost-warning-text">
            {captureError}
          </p>
          {missingPermission && (
            <button
              onClick={() => window.ghostAPI.openPrivacySettings(missingPermission)}
              className="shrink-0 text-subhead text-ghost-accent hover:underline"
            >
              Open System Settings
            </button>
          )}
        </div>
      )}

      {/* Transcript display — drag the bottom edge to resize vertically */}
      {(hasTranscript || status === 'listening') && (
        <div className="space-y-1 animate-fade-in">
          <div
            ref={transcriptScrollRef}
            onScroll={handleTranscriptScroll}
            className="bg-ghost-fill border border-ghost-border rounded-xl px-2.5 py-2 overflow-y-auto resize-y h-24 min-h-[48px] max-h-[480px]"
            title="Drag the bottom edge to resize"
          >
            {hasTranscript ? (
              <div className="space-y-1">
                {segments.map((seg, i) => (
                  seg.speaker ? (
                    <p key={i} className="text-callout leading-relaxed">
                      {renaming?.index === i && renaming.label === seg.speaker ? (
                        <input
                          autoFocus
                          aria-label={`Name for speaker ${seg.speaker}`}
                          value={renaming.draft}
                          onChange={e => setRenaming({ label: seg.speaker, index: i, draft: e.target.value })}
                          onKeyDown={e => {
                            if (e.key === 'Enter') commitRename()
                            if (e.key === 'Escape') setRenaming(null)
                          }}
                          onBlur={commitRename}
                          placeholder={seg.speaker}
                          className="w-20 mr-1 px-1 rounded text-footnote bg-ghost-fill-strong text-ghost-text border border-ghost-accent/50 focus:outline-none align-middle"
                        />
                      ) : isRenamable(seg.speaker) ? (
                        <button
                          onClick={() => setRenaming({ label: seg.speaker, index: i, draft: speakerNames[seg.speaker] ?? '' })}
                          className={`inline-block px-1 rounded text-footnote font-medium mr-1 align-middle hover:ring-1 hover:ring-current ${speakerChipClass(seg.speaker)}`}
                          title="Click to rename this speaker"
                        >
                          {displaySpeaker(seg.speaker, speakerNames)}
                        </button>
                      ) : (
                        <span className={`inline-block px-1 rounded text-footnote font-medium mr-1 align-middle ${speakerChipClass(seg.speaker)}`}>
                          {seg.speaker}
                        </span>
                      )}
                      <span className="text-ghost-text">{seg.text}</span>
                    </p>
                  ) : (
                    <p key={i} className="text-callout text-ghost-text leading-relaxed">{seg.text}</p>
                  )
                ))}
              </div>
            ) : (
              <p className="text-callout text-ghost-text-tertiary italic">
                Transcription will appear here...
              </p>
            )}
          </div>
          {offerNotes && onNotes && hasTranscript && status === 'idle' && (
            <div className="flex items-center gap-1.5 text-subhead text-ghost-text-muted animate-fade-in">
              <span>Recording stopped. Generate meeting notes?</span>
              <button
                onClick={handleNotes}
                disabled={!isConnected}
                className="shrink-0 whitespace-nowrap px-1.5 py-0.5 rounded-full font-medium bg-amber-500/15 dark:bg-amber-500/25 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 disabled:opacity-30 transition-colors"
              >
                Generate notes
              </button>
              <button
                onClick={() => setOfferNotes(false)}
                className="px-1 rounded hover:bg-ghost-fill-strong transition-colors"
                title="Dismiss"
                aria-label="Dismiss"
              >
                ×
              </button>
            </div>
          )}
          {hasTranscript && (
            <div className="flex flex-wrap gap-1 whitespace-nowrap" data-testid="transcript-actions">
              <button
                onClick={handleSendTranscript}
                disabled={!isConnected}
                className="px-2 py-0.5 rounded-full text-subhead font-medium bg-ghost-accent/15 dark:bg-ghost-accent/25 text-ghost-accent hover:bg-ghost-accent/25 dark:hover:bg-ghost-accent/35 disabled:opacity-30 transition-colors"
              >
                Suggest reply
              </button>
              <button
                onClick={handleSummarizeTranscript}
                disabled={!isConnected}
                className="px-2 py-0.5 rounded-full text-subhead font-medium bg-purple-500/15 dark:bg-purple-500/25 text-purple-700 dark:text-purple-300 hover:bg-purple-500/25 dark:hover:bg-purple-500/35 disabled:opacity-30 transition-colors"
              >
                Summarize
              </button>
              <button
                onClick={handleSummarizePTTranscript}
                disabled={!isConnected}
                className="px-2 py-0.5 rounded-full text-subhead font-medium bg-blue-500/15 dark:bg-blue-500/25 text-blue-700 dark:text-blue-300 hover:bg-blue-500/25 dark:hover:bg-blue-500/35 disabled:opacity-30 transition-colors"
              >
                Summary PT
              </button>
              {onNotes && (
                <button
                  onClick={handleNotes}
                  disabled={!isConnected}
                  className="px-2 py-0.5 rounded-full text-subhead font-medium bg-amber-500/15 dark:bg-amber-500/25 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 dark:hover:bg-amber-500/35 disabled:opacity-30 transition-colors"
                  title="Generate meeting notes (summary, decisions, action items, open questions)"
                >
                  Notes
                </button>
              )}
              {onCoach && (
                <button
                  onClick={handleCoach}
                  disabled={!isConnected || mySpeech.length === 0}
                  className="px-2 py-0.5 rounded-full text-subhead font-medium bg-teal-500/15 dark:bg-teal-500/25 text-teal-700 dark:text-teal-300 hover:bg-teal-500/25 dark:hover:bg-teal-500/35 disabled:opacity-30 transition-colors"
                  title={mySpeech.length > 0
                    ? 'Review the grammar of what you said, with tips to improve'
                    : 'Coach reviews what you said: record with Mic or Both'}
                >
                  Coach
                </button>
              )}
              <button
                onClick={handleSaveTranscript}
                disabled={isSavingTranscript}
                className="px-2 py-0.5 rounded-full text-subhead font-medium bg-green-500/15 dark:bg-green-500/25 text-green-700 dark:text-green-300 hover:bg-green-500/25 dark:hover:bg-green-500/35 disabled:opacity-30 transition-colors"
                title="Save transcription to .txt"
              >
                {isSavingTranscript ? 'Saving...' : 'Save'}
              </button>
              <button
                onClick={() => confirm('transcript', handleClearTranscript)}
                onBlur={cancel}
                className={`px-2 py-0.5 rounded-full text-subhead transition-colors ${clearArmed
                  ? 'bg-ghost-error/15 text-ghost-error-text ring-1 ring-ghost-error'
                  : 'bg-ghost-fill text-ghost-text-muted hover:bg-ghost-fill-strong'}`}
                title={clearArmed ? 'Click again to clear the transcript' : 'Clear the transcript'}
                aria-label={clearArmed ? 'Click again to clear the transcript' : 'Clear the transcript'}
              >
                {clearArmed ? 'Clear?' : 'Clear'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
