import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AudioCapture } from '../components/AudioCapture'
import { levelFromRms } from '../hooks/useNativeAudioGraph'
import type { NativeAudioAPI, NativeAudioEvent } from '../types'

// Tauri: capture + Whisper run in the app process and segments arrive as text
function fakeNativeAudio() {
  const listeners = new Set<(e: NativeAudioEvent) => void>()
  const api: NativeAudioAPI & { emit: (e: NativeAudioEvent) => void } = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    onEvent: cb => { listeners.add(cb); return () => { listeners.delete(cb) } },
    emit: e => listeners.forEach(cb => cb(e)),
  }
  return api
}

const segment = (channel: 'mic' | 'system', text: string): NativeAudioEvent => ({
  type: 'segment', channel, text, language: 'en', audio_ms: 2000, transcribe_ms: 300, queued: 0, ended_at: Date.now(),
})

const props = {
  onTranscription: vi.fn(),
  onSummarize: vi.fn(),
  onSummarizePT: vi.fn(),
  isConnected: true,
  settings: {
    selectedModel: 'gemma4:latest',
    ollamaBaseUrl: 'http://localhost:11434',
    transcriptionInterval: 12,
    speakerThreshold: 0.85,
    whisperModel: 'onnx-community/whisper-small',
    transcriptionLanguage: 'portuguese',
  },
}

describe('native audio pipeline (Tauri)', () => {
  let native: ReturnType<typeof fakeNativeAudio>

  beforeEach(() => {
    native = fakeNativeAudio()
    window.ghostAPI.nativeAudio = native
    window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-small' })
    window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-small' })
  })

  it('starts the native capture with the source, model, language and interval', async () => {
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Both'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalledWith({
      source: 'both', language: 'portuguese', model: 'onnx-community/whisper-small', maxSegmentSeconds: 12,
    }))
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })

  it('asks for the microphone before a Mic or Both recording and stops when denied', async () => {
    window.ghostAPI.requestMicPermission = vi.fn().mockResolvedValue({ granted: false })
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Mic'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    expect(await screen.findByText(/Microphone permission denied/)).toBeInTheDocument()
    expect(window.ghostAPI.requestMicPermission).toHaveBeenCalled()
    expect(native.start).not.toHaveBeenCalled()
  })

  it('does not ask for the microphone for System audio', async () => {
    window.ghostAPI.requestMicPermission = vi.fn().mockResolvedValue({ granted: false })
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('System'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())
    expect(window.ghostAPI.requestMicPermission).not.toHaveBeenCalled()
  })

  it('shows transcribed segments without running Whisper in the renderer', async () => {
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Mic'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())

    act(() => native.emit(segment('mic', 'hello from the native pipeline')))
    expect(await screen.findByText('hello from the native pipeline')).toBeInTheDocument()
    expect(window.ghostAPI.whisperTranscribe).not.toHaveBeenCalled()
  })

  it('drops mic echo of system audio in Both mode', async () => {
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Both'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())

    act(() => native.emit(segment('system', 'we should ship the release on friday')))
    expect(await screen.findByText('we should ship the release on friday')).toBeInTheDocument()
    act(() => native.emit(segment('mic', 'we should ship the release on friday')))
    act(() => native.emit(segment('mic', 'sounds good to me')))
    // Without Speakers both channels share one unlabeled segment
    const box = await screen.findByText(/sounds good to me/)
    expect(box.textContent?.match(/ship the release/g)).toHaveLength(1)
  })

  it('shows native errors and waits for the native queue on Stop', async () => {
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Mic'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())

    act(() => native.emit({ type: 'error', message: 'Microphone unavailable' }))
    expect(await screen.findByText(/Microphone unavailable/)).toBeInTheDocument()

    fireEvent.click(await screen.findByTitle(/Stop/))
    await waitFor(() => expect(native.stop).toHaveBeenCalled())
  })

  it('reports a failed start as an error', async () => {
    native.start = vi.fn().mockRejectedValue('Screen Recording permission is required')
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    expect(await screen.findByText(/Screen Recording permission is required/)).toBeInTheDocument()
  })

  it('labels system speakers from the embeddings the native pipeline sends', async () => {
    window.ghostAPI.embedLoad = vi.fn().mockResolvedValue({ status: 'ready' })
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('System'))
    fireEvent.click(await screen.findByText('Speakers'))
    await waitFor(() => expect(window.ghostAPI.embedLoad).toHaveBeenCalled())
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())

    act(() => native.emit({ ...segment('system', 'first voice speaking'), embedding: [1, 0] }))
    expect(await screen.findByText('first voice speaking')).toBeInTheDocument()
    act(() => native.emit({ ...segment('system', 'second voice answering'), embedding: [0, 1] }))
    expect(await screen.findByText('second voice answering')).toBeInTheDocument()
    const chips = screen.getAllByTitle('Click to rename this speaker').map(c => c.textContent?.trim())
    expect(chips).toEqual(['A', 'B'])
    // The renderer has no audio for native segments: nothing is embedded here
    expect(window.ghostAPI.embedSpeaker).not.toHaveBeenCalled()
  })

  it('maps RMS to a 0-1 meter level', () => {
    expect(levelFromRms(0)).toBe(0)
    expect(levelFromRms(-1)).toBe(0)
    expect(levelFromRms(0.04)).toBeCloseTo(0.4)
    expect(levelFromRms(1)).toBe(1)
  })
})
