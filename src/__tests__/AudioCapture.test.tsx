import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { AudioCapture } from '../components/AudioCapture'
import { nativeAudio, segment } from './fixtures'

const defaultProps = {
  onTranscription: vi.fn(),
  onSummarize: vi.fn(),
  onSummarizePT: vi.fn(),
  isConnected: true,
  settings: {
    selectedModel: 'gemma4:latest',
    ollamaBaseUrl: 'http://localhost:11434',
    transcriptionInterval: 10,
    contextLength: 8192,
    speakerThreshold: 0.85,
  },
}

describe('AudioCapture', () => {
  describe('rendering with whisper ready', () => {
    beforeEach(() => {
      // Make whisper ready so audio source buttons appear
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready' })
    })

    it('should render audio source toggle buttons when whisper is ready', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        expect(screen.getByText('Mic')).toBeInTheDocument()
        expect(screen.getByText('System')).toBeInTheDocument()
        expect(screen.getByText('Both')).toBeInTheDocument()
      })
    })

    it('should default to system audio source', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        const systemButton = screen.getByText('System')
        expect(systemButton.className).toContain('bg-ghost-surface')
      })
    })

    it('should toggle to mic when Mic is clicked', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        expect(screen.getByText('Mic')).toBeInTheDocument()
      })
      const micButton = screen.getByText('Mic')
      fireEvent.click(micButton)
      expect(micButton.className).toContain('bg-ghost-surface')
    })

    it('should toggle to both when Both is clicked', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        expect(screen.getByText('Both')).toBeInTheDocument()
      })
      const bothButton = screen.getByText('Both')
      fireEvent.click(bothButton)
      expect(bothButton.className).toContain('bg-ghost-surface')
    })

    it('should show record button when whisper ready', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        // When whisper is ready + status idle + source 'system', title is "Transcribe: Audio from meetings/videos"
        const recordButton = screen.getByTitle(/Transcribe/)
        expect(recordButton).toBeInTheDocument()
      })
    })

    it('should render the Speakers (diarization) toggle', async () => {
      render(<AudioCapture {...defaultProps} />)
      await waitFor(() => {
        expect(screen.getByText('Speakers')).toBeInTheDocument()
      })
    })

    it('should load the speaker-embedding model when Speakers is enabled', async () => {
      render(<AudioCapture {...defaultProps} />)
      const toggle = await screen.findByText('Speakers')
      fireEvent.click(toggle)
      await waitFor(() => {
        expect(window.ghostAPI.embedLoad).toHaveBeenCalled()
      })
    })
  })

  describe('rendering with whisper loading', () => {
    it('should show loading state when whisper is loading', () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'loading' })
      render(<AudioCapture {...defaultProps} />)
      expect(screen.getByText('Initializing Whisper...')).toBeInTheDocument()
    })

    it('should show disabled record button when loading', () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'loading' })
      render(<AudioCapture {...defaultProps} />)
      const button = screen.getByTitle('Waiting for Whisper...')
      expect(button).toBeDisabled()
    })
  })

  describe('whisper error', () => {
    it('should show error message and retry button', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'error', error: 'Download failed' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'error', error: 'Download failed' })
      render(<AudioCapture {...defaultProps} />)

      await waitFor(() => {
        // Error text is rendered as "Whisper: Download failed"
        expect(screen.getByText(/Download failed/)).toBeInTheDocument()
        expect(screen.getByText('Retry')).toBeInTheDocument()
      })
    })
  })

  describe('whisper model loading', () => {
    it('should trigger model load when whisper is idle', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      render(<AudioCapture {...defaultProps} />)

      await waitFor(() => {
        expect(window.ghostAPI.whisperLoad).toHaveBeenCalled()
      })
    })
  })

  describe('props', () => {
    it('should accept all callbacks without error', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready' })
      const onTranscription = vi.fn()
      const onSummarize = vi.fn()
      const onSummarizePT = vi.fn()
      render(
        <AudioCapture
          {...defaultProps}
          onTranscription={onTranscription}
          onSummarize={onSummarize}
          onSummarizePT={onSummarizePT}
        />
      )
      await waitFor(() => {
        expect(screen.getByText('Mic')).toBeInTheDocument()
      })
    })

    it('should use settings.transcriptionInterval', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready' })
      render(
        <AudioCapture
          {...defaultProps}
          settings={{ ...defaultProps.settings, transcriptionInterval: 5 }}
        />
      )
      await waitFor(() => {
        expect(screen.getByText('Mic')).toBeInTheDocument()
      })
    })
  })

  describe('whisper model and notes', () => {
    // Start a mic recording; phrases then arrive from the native mock
    async function startRecording() {
      fireEvent.click(await screen.findByText('Mic'))
      fireEvent.click(await screen.findByTitle(/Transcribe/))
      await waitFor(() => expect(nativeAudio().start).toHaveBeenCalled())
      return (text: string) => act(() => nativeAudio().emit(segment('mic', text)))
    }

    it('should load the Whisper model chosen in Settings', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      render(<AudioCapture {...defaultProps} settings={{ ...defaultProps.settings, whisperModel: 'onnx-community/whisper-small' }} />)
      await waitFor(() => expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-small', false))
    })

    it('should ask before downloading a missing Whisper model', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn()
        .mockResolvedValueOnce({ status: 'missing', model: 'onnx-community/whisper-base' })
        .mockResolvedValueOnce({ status: 'ready', model: 'onnx-community/whisper-base' })
      render(<AudioCapture {...defaultProps} settings={{ ...defaultProps.settings, whisperModel: 'onnx-community/whisper-base' }} />)

      const download = await screen.findByText('Download')
      expect(screen.getByText(/isn't downloaded/)).toBeInTheDocument()
      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledTimes(1)
      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-base', false)

      fireEvent.click(download)
      await waitFor(() => expect(window.ghostAPI.whisperLoad).toHaveBeenLastCalledWith('onnx-community/whisper-base', true))
    })

    it('should not load Whisper until allowed', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      const { rerender } = render(<AudioCapture {...defaultProps} canLoadWhisper={false} />)
      await new Promise(r => setTimeout(r, 20))
      expect(window.ghostAPI.whisperLoad).not.toHaveBeenCalled()
      rerender(<AudioCapture {...defaultProps} canLoadWhisper={true} />)
      await waitFor(() => expect(window.ghostAPI.whisperLoad).toHaveBeenCalled())
    })

    it('should pass the transcription language to the native pipeline', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-base' })
      render(<AudioCapture {...defaultProps} settings={{ ...defaultProps.settings, whisperModel: 'onnx-community/whisper-base', transcriptionLanguage: 'portuguese' }} />)
      await startRecording()
      expect(nativeAudio().start).toHaveBeenCalledWith(expect.objectContaining({ language: 'portuguese', model: 'onnx-community/whisper-base' }))
    })

    it('should defer a model switch until recording stops', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-tiny' })
      window.ghostAPI.whisperLoad = vi.fn().mockImplementation(async (model: string) => ({ status: 'ready', model }))
      const tiny = { ...defaultProps.settings, whisperModel: 'onnx-community/whisper-tiny' }
      {
        const { rerender } = render(<AudioCapture {...defaultProps} settings={tiny} />)
        await startRecording()

        rerender(<AudioCapture {...defaultProps} settings={{ ...tiny, whisperModel: 'onnx-community/whisper-base' }} />)
        expect(await screen.findByText(/new Whisper model will load when you stop recording/)).toBeInTheDocument()
        expect(window.ghostAPI.whisperLoad).not.toHaveBeenCalledWith('onnx-community/whisper-base')

        fireEvent.click(screen.getByTitle('Stop'))
        await waitFor(() => expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-base', false))
      }
    })

    it('should offer meeting notes after Stop and via the Notes button', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      const onNotes = vi.fn()
      {
        render(<AudioCapture {...defaultProps} onNotes={onNotes} />)
        const say = await startRecording()
        say('transcribed text')
        expect(await screen.findByText('transcribed text')).toBeInTheDocument()

        // Notes sits in the action row next to Summarize / Summary PT
        fireEvent.click(screen.getByText('Notes'))
        expect(onNotes).toHaveBeenCalledTimes(1)
        expect(screen.queryByText(/Generate meeting notes\?/)).toBeNull()

        fireEvent.click(screen.getByTitle('Stop'))
        expect(await screen.findByText(/Recording stopped. Generate meeting notes\?/)).toBeInTheDocument()
        fireEvent.click(screen.getByText('Generate notes'))
        expect(onNotes).toHaveBeenCalledTimes(2)
        expect(screen.queryByText(/Generate meeting notes\?/)).toBeNull()
      }
    })

    it('should let the notes offer be dismissed', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      {
        render(<AudioCapture {...defaultProps} onNotes={vi.fn()} />)
        const say = await startRecording()
        say('transcribed text')
        await screen.findByText('transcribed text')
        fireEvent.click(screen.getByTitle('Stop'))
        await screen.findByText(/Generate meeting notes\?/)
        fireEvent.click(screen.getByTitle('Dismiss'))
        expect(screen.queryByText(/Generate meeting notes\?/)).toBeNull()
      }
    })

    it('should not offer notes after stopping with no transcript', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      {
        render(<AudioCapture {...defaultProps} onNotes={vi.fn()} />)
        await startRecording()
        fireEvent.click(screen.getByTitle('Stop'))
        await screen.findByTitle(/Transcribe/)
        expect(screen.queryByText(/Generate meeting notes\?/)).toBeNull()
      }
    })
  })
})
