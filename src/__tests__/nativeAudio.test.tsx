import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AudioCapture } from '../components/AudioCapture'
import { levelFromRms } from '../hooks/useNativeAudioGraph'
import { nativeAudio, segment } from './fixtures'

// Tauri: capture, Whisper and the labels run in the app process; phrases arrive as text

const props = {
  onTranscription: vi.fn(),
  onSummarize: vi.fn(),
  onSummarizePT: vi.fn(),
  isConnected: true,
  settings: {
    selectedModel: 'llama.cpp/gemma-4-E4B-it.Q4_K_M',
    transcriptionInterval: 12,
    speakerThreshold: 0.85,
    whisperModel: 'onnx-community/whisper-small',
    transcriptionLanguage: 'portuguese',
  },
}

describe('native audio pipeline (Tauri)', () => {
  let native: ReturnType<typeof nativeAudio>

  beforeEach(() => {
    native = nativeAudio()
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

  it('shows transcribed segments', async () => {
    render(<AudioCapture {...props} />)
    fireEvent.click(await screen.findByText('Mic'))
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())

    act(() => native.emit(segment('mic', 'hello from the native pipeline')))
    expect(await screen.findByText('hello from the native pipeline')).toBeInTheDocument()
  })

  it('warns when the audio is in another language than the chosen one', async () => {
    const english = { ...props, settings: { ...props.settings, transcriptionLanguage: 'english' } }
    const { rerender } = render(<AudioCapture {...english} />)
    fireEvent.click(await screen.findByTitle(/Transcribe/))
    await waitFor(() => expect(native.start).toHaveBeenCalled())
    expect(screen.queryByText(/This sounds like/)).not.toBeInTheDocument()

    act(() => native.emit({ type: 'language', detected: 'portuguese' }))
    expect(await screen.findByText(/This sounds like Portuguese, but transcription is set to English/))
      .toHaveTextContent('set Language to Portuguese')

    // A language the UI doesn't list: Auto-detect covers it
    act(() => native.emit({ type: 'language', detected: 'polish' }))
    expect(await screen.findByText(/This sounds like Polish/)).toHaveTextContent('set Language to Auto-detect')

    // Fixed in Settings
    rerender(<AudioCapture {...english} settings={{ ...english.settings, transcriptionLanguage: 'auto' }} />)
    expect(screen.queryByText(/This sounds like/)).not.toBeInTheDocument()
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

  it('maps RMS to a 0-1 meter level', () => {
    expect(levelFromRms(0)).toBe(0)
    expect(levelFromRms(-1)).toBe(0)
    expect(levelFromRms(0.04)).toBeCloseTo(0.4)
    expect(levelFromRms(1)).toBe(1)
  })
})
