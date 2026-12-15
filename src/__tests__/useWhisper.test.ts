import { renderHook, act, waitFor } from '@testing-library/react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useWhisper } from '../hooks/useWhisper'

describe('useWhisper', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('initialization', () => {
    it('should start with idle status', () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      const { result } = renderHook(() => useWhisper())
      expect(result.current.status).toBe('idle')
      expect(result.current.progress).toBe(0)
      expect(result.current.error).toBeNull()
    })

    it('should check whisper status on mount', () => {
      renderHook(() => useWhisper())
      expect(window.ghostAPI.whisperStatus).toHaveBeenCalled()
    })

    it('should register progress listener on mount', () => {
      renderHook(() => useWhisper())
      expect(window.ghostAPI.onWhisperProgress).toHaveBeenCalled()
    })

    it('should set ready if whisperStatus returns ready', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => {
        expect(result.current.status).toBe('ready')
        expect(result.current.progress).toBe(100)
      })
    })

    it('should set loading if whisperStatus returns loading', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'loading' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => {
        expect(result.current.status).toBe('loading')
      })
    })

    it('should set error if whisperStatus returns error', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'error', error: 'ONNX failed' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => {
        expect(result.current.status).toBe('error')
        expect(result.current.error).toBe('ONNX failed')
      })
    })
  })

  describe('loadModel', () => {
    it('should call whisperLoad and set ready on success', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready' })
      const { result } = renderHook(() => useWhisper())

      await act(async () => {
        await result.current.loadModel()
      })

      expect(window.ghostAPI.whisperLoad).toHaveBeenCalled()
      expect(result.current.status).toBe('ready')
      expect(result.current.progress).toBe(100)
    })

    it('should not call whisperLoad if already ready', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => expect(result.current.status).toBe('ready'))

      await act(async () => {
        await result.current.loadModel()
      })

      expect(window.ghostAPI.whisperLoad).not.toHaveBeenCalled()
    })

    it('should set error on load failure', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'error', error: 'Download failed' })
      const { result } = renderHook(() => useWhisper())

      await act(async () => {
        await result.current.loadModel()
      })

      expect(result.current.status).toBe('error')
      expect(result.current.error).toBe('Download failed')
    })

    it('should handle exception during load', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn().mockRejectedValue(new Error('Network error'))
      const { result } = renderHook(() => useWhisper())

      await act(async () => {
        await result.current.loadModel()
      })

      expect(result.current.status).toBe('error')
      expect(result.current.error).toBe('Network error')
    })
  })

  describe('downloads only on request', () => {
    it('should report a missing model without downloading it', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'missing', model: 'onnx-community/whisper-base' })
      const { result } = renderHook(() => useWhisper('onnx-community/whisper-base'))

      await act(async () => {
        await result.current.loadModel()
      })

      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledTimes(1)
      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-base', false)
      expect(result.current.status).toBe('missing')
      expect(result.current.needsReload).toBe(false)
    })

    it('should download only through downloadModel', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn()
        .mockResolvedValueOnce({ status: 'missing', model: 'onnx-community/whisper-base' })
        .mockResolvedValueOnce({ status: 'ready', model: 'onnx-community/whisper-base' })
      const { result } = renderHook(() => useWhisper('onnx-community/whisper-base'))

      await act(async () => {
        await result.current.loadModel()
      })
      await act(async () => {
        await result.current.downloadModel()
      })

      expect(window.ghostAPI.whisperLoad).toHaveBeenLastCalledWith('onnx-community/whisper-base', true)
      expect(result.current.status).toBe('ready')
    })

    it('should check again when another model is selected while one is missing', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'missing', model: 'onnx-community/whisper-base' })
      const { result, rerender } = renderHook(({ model }) => useWhisper(model), { initialProps: { model: 'onnx-community/whisper-base' } })

      await act(async () => {
        await result.current.loadModel()
      })
      rerender({ model: 'onnx-community/whisper-tiny' })

      expect(result.current.needsReload).toBe(true)
    })
  })

  describe('transcribe', () => {
    it('should return transcribed text on success', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      window.ghostAPI.whisperTranscribe = vi.fn().mockResolvedValue({ success: true, text: 'hello world' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => expect(result.current.status).toBe('ready'))

      let text = ''
      await act(async () => {
        text = await result.current.transcribe(new Float32Array([0.1, 0.2, 0.3]))
      })

      expect(text).toBe('hello world')
      expect(window.ghostAPI.whisperTranscribe).toHaveBeenCalled()
    })

    it('should throw if not ready', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })
      const { result } = renderHook(() => useWhisper())

      await expect(
        act(async () => {
          await result.current.transcribe(new Float32Array([0.1]))
        })
      ).rejects.toThrow('Whisper not loaded')
    })

    it('should return empty string for empty audio', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => expect(result.current.status).toBe('ready'))

      let text = ''
      await act(async () => {
        text = await result.current.transcribe(new Float32Array([]))
      })

      expect(text).toBe('')
    })

    it('should throw on transcription error', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
      window.ghostAPI.whisperTranscribe = vi.fn().mockResolvedValue({ success: false, error: 'ONNX runtime error' })
      const { result } = renderHook(() => useWhisper())

      await waitFor(() => expect(result.current.status).toBe('ready'))

      await expect(
        act(async () => {
          await result.current.transcribe(new Float32Array([0.1, 0.2]))
        })
      ).rejects.toThrow('ONNX runtime error')
    })
  })

  describe('progress callback', () => {
    it('should update progress on download events', async () => {
      let progressCallback: any = null
      window.ghostAPI.onWhisperProgress = vi.fn().mockImplementation((cb) => {
        progressCallback = cb
        return () => {}
      })
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })

      const { result } = renderHook(() => useWhisper())

      act(() => {
        progressCallback({ status: 'download', message: 'Downloading... 50%', progress: 50 })
      })

      expect(result.current.status).toBe('loading')
      expect(result.current.progress).toBe(50)
      expect(result.current.progressMessage).toBe('Downloading... 50%')
    })

    it('should set ready on ready event', async () => {
      let progressCallback: any = null
      window.ghostAPI.onWhisperProgress = vi.fn().mockImplementation((cb) => {
        progressCallback = cb
        return () => {}
      })
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })

      const { result } = renderHook(() => useWhisper())

      act(() => {
        progressCallback({ status: 'ready', message: 'Whisper ready', progress: 100 })
      })

      expect(result.current.status).toBe('ready')
      expect(result.current.progress).toBe(100)
    })

    it('should set error on error event', async () => {
      let progressCallback: any = null
      window.ghostAPI.onWhisperProgress = vi.fn().mockImplementation((cb) => {
        progressCallback = cb
        return () => {}
      })
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'idle' })

      const { result } = renderHook(() => useWhisper())

      act(() => {
        progressCallback({ status: 'error', message: 'Model load failed', progress: 0 })
      })

      expect(result.current.status).toBe('error')
      expect(result.current.error).toBe('Model load failed')
    })
  })

  describe('model and language', () => {
    it('should load the requested model', async () => {
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-small' })
      const { result } = renderHook(() => useWhisper('onnx-community/whisper-small', 'portuguese'))
      await act(async () => {
        await result.current.loadModel()
      })
      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-small', false)
      expect(result.current.loadedModel).toBe('onnx-community/whisper-small')
      expect(result.current.needsReload).toBe(false)
    })

    it('should pass the current language with each transcription', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-base' })
      const { result, rerender } = renderHook(
        ({ lang }) => useWhisper('onnx-community/whisper-base', lang),
        { initialProps: { lang: 'portuguese' } },
      )
      await waitFor(() => expect(result.current.status).toBe('ready'))

      await act(async () => {
        await result.current.transcribe(new Float32Array([0.1, 0.2]))
      })
      expect(window.ghostAPI.whisperTranscribe).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), 'portuguese')

      rerender({ lang: 'auto' })
      await act(async () => {
        await result.current.transcribe(new Float32Array([0.1, 0.2]))
      })
      expect(window.ghostAPI.whisperTranscribe).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), 'auto')
    })

    it('should flag a reload when a different model is selected, then load it', async () => {
      window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-tiny' })
      window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready', model: 'onnx-community/whisper-base' })
      const { result, rerender } = renderHook(
        ({ model }) => useWhisper(model, 'english'),
        { initialProps: { model: 'onnx-community/whisper-tiny' } },
      )
      await waitFor(() => expect(result.current.loadedModel).toBe('onnx-community/whisper-tiny'))
      expect(result.current.needsReload).toBe(false)

      rerender({ model: 'onnx-community/whisper-base' })
      expect(result.current.needsReload).toBe(true)

      await act(async () => {
        await result.current.loadModel()
      })
      expect(window.ghostAPI.whisperLoad).toHaveBeenCalledWith('onnx-community/whisper-base', false)
      expect(result.current.needsReload).toBe(false)
    })

    it('should track the model reported by progress events', async () => {
      let progressCallback: any = null
      window.ghostAPI.onWhisperProgress = vi.fn().mockImplementation((cb) => {
        progressCallback = cb
        return () => {}
      })
      const { result } = renderHook(() => useWhisper('onnx-community/whisper-base.en', 'english'))
      act(() => {
        progressCallback({ status: 'ready', message: 'Whisper ready', progress: 100, model: 'onnx-community/whisper-base.en' })
      })
      expect(result.current.loadedModel).toBe('onnx-community/whisper-base.en')
    })
  })
})
