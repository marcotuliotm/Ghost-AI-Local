import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { BuiltInModels } from '../components/BuiltInModels'
import type { LlamaCppDownloadProgress } from '../types'
import { CONFIRM_TIMEOUT_MS } from '../hooks/useConfirmClick'

const E4B_FILE = 'gemma-4-E4B-it.Q4_K_M.gguf'
const E4B_NAME = 'llama.cpp/gemma-4-E4B-it.Q4_K_M'

const installed = (fileName: string, size = 5_390_341_568) => ({ fileName, size, modifiedAt: '2026-01-01T00:00:00.000Z' })

describe('BuiltInModels', () => {
  it('should list the Gemma 4 catalog with download buttons', async () => {
    render(<BuiltInModels selectedModel="llama.cpp/gemma-4-E4B-it.Q4_K_M" onUse={vi.fn()} />)
    await waitFor(() => expect(window.ghostAPI.llamaCppList).toHaveBeenCalled())
    expect(screen.getByText('Gemma 4 E2B')).toBeInTheDocument()
    expect(screen.getByText('Gemma 4 E4B')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Download' }).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/nothing leaves it/)).toBeInTheDocument()
  })

  it('should offer image support for a downloaded model without it (Tauri)', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({
      installed: [{ ...installed(E4B_FILE), vision: false }],
      downloads: [],
      imageSupport: true,
    })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const add = await screen.findByRole('button', { name: /Add image support/ })
    expect(add).toHaveTextContent('533.9 MB')
    expect(screen.getByText(/Image support \(to read screenshots\)/)).toBeInTheDocument()
    fireEvent.click(add)
    expect(window.ghostAPI.llamaCppDownload).toHaveBeenCalledWith('gemma-4-e4b')
  })

  it('should not offer image support where the engine is text-only (Electron)', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({ installed: [installed(E4B_FILE)], downloads: [] })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    await screen.findByText(/Downloaded/)
    expect(screen.queryByRole('button', { name: /Add image support/ })).not.toBeInTheDocument()
    expect(screen.getByText(/Text only/)).toBeInTheDocument()
  })

  it('should hide the notes in compact mode', () => {
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} compact />)
    expect(screen.queryByText(/nothing leaves it/)).not.toBeInTheDocument()
  })

  it('should download, show progress and refresh the model list', async () => {
    let progress!: (p: LlamaCppDownloadProgress) => void
    vi.mocked(window.ghostAPI.onLlamaCppProgress).mockImplementation(cb => { progress = cb; return () => {} })
    let finish!: (v: { success: boolean }) => void
    vi.mocked(window.ghostAPI.llamaCppDownload).mockReturnValue(new Promise(r => { finish = r }) as any)
    const onChange = vi.fn()
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} onChange={onChange} />)

    const row = screen.getByTestId('builtin-gemma-4-e4b')
    fireEvent.click(within(row).getByRole('button', { name: 'Download' }))
    expect(window.ghostAPI.llamaCppDownload).toHaveBeenCalledWith('gemma-4-e4b')
    act(() => progress({ id: 'gemma-4-e4b', downloaded: 2_695_170_784, total: 5_390_341_568 }))
    expect(within(row).getByText(/50% of/)).toBeInTheDocument()

    fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
    expect(window.ghostAPI.llamaCppCancel).toHaveBeenCalledWith('gemma-4-e4b')

    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({ installed: [installed(E4B_FILE)], downloads: [] })
    await act(async () => finish({ success: true }))
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Use' })).toBeInTheDocument())
    expect(onChange).toHaveBeenCalled()
  })

  it('should show download errors but not a cancel', async () => {
    vi.mocked(window.ghostAPI.llamaCppDownload).mockResolvedValueOnce({ success: false, error: 'HTTP 503' })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const row = screen.getByTestId('builtin-gemma-4-e2b')
    fireEvent.click(within(row).getByRole('button', { name: 'Download' }))
    expect(await within(row).findByRole('alert')).toHaveTextContent('HTTP 503')

    vi.mocked(window.ghostAPI.llamaCppDownload).mockResolvedValueOnce({ success: false, canceled: true })
    fireEvent.click(within(row).getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(within(row).queryByRole('alert')).not.toBeInTheDocument())
  })

  it('should use a downloaded model and mark the one in use', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({
      installed: [installed(E4B_FILE), installed('my-model.gguf', 1000)],
      downloads: [],
    })
    const onUse = vi.fn()
    const { rerender } = render(<BuiltInModels selectedModel="" onUse={onUse} />)
    const row = screen.getByTestId('builtin-gemma-4-e4b')
    fireEvent.click(await within(row).findByRole('button', { name: 'Use' }))
    expect(onUse).toHaveBeenCalledWith(E4B_NAME)
    // Hand-copied GGUFs are listed too
    expect(screen.getByText('my-model')).toBeInTheDocument()

    rerender(<BuiltInModels selectedModel={E4B_NAME} onUse={onUse} />)
    expect(within(row).getByText('In use')).toBeInTheDocument()
  })

  it('should ask for a second click before deleting', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({ installed: [installed(E4B_FILE)], downloads: [] })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const row = screen.getByTestId('builtin-gemma-4-e4b')
    fireEvent.click(await within(row).findByRole('button', { name: 'Delete' }))
    expect(window.ghostAPI.llamaCppDelete).not.toHaveBeenCalled()
    fireEvent.click(within(row).getByRole('button', { name: 'Click again to delete' }))
    await waitFor(() => expect(window.ghostAPI.llamaCppDelete).toHaveBeenCalledWith(E4B_FILE))
  })

  it('should disarm Delete after the timeout and when focus leaves', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({ installed: [installed(E4B_FILE)], downloads: [] })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const row = screen.getByTestId('builtin-gemma-4-e4b')
    const del = await within(row).findByRole('button', { name: 'Delete' })

    vi.useFakeTimers()
    try {
      fireEvent.click(del)
      expect(del).toHaveTextContent('Click again to delete')
      act(() => { vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS) })
      expect(del).toHaveTextContent(/^Delete$/)
    } finally {
      vi.useRealTimers()
    }

    fireEvent.click(del)
    fireEvent.blur(del)
    expect(del).toHaveTextContent(/^Delete$/)
    fireEvent.click(del)
    expect(window.ghostAPI.llamaCppDelete).not.toHaveBeenCalled()
  })

  it('should show a failed delete next to the model', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({ installed: [installed(E4B_FILE)], downloads: [] })
    vi.mocked(window.ghostAPI.llamaCppDelete).mockResolvedValueOnce({ success: false, error: 'file is in use' })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const row = screen.getByTestId('builtin-gemma-4-e4b')
    fireEvent.click(await within(row).findByRole('button', { name: 'Delete' }))
    fireEvent.click(within(row).getByRole('button', { name: 'Click again to delete' }))
    expect(await within(row).findByRole('alert')).toHaveTextContent("Couldn't delete: file is in use")

    // A retry that works clears it
    fireEvent.click(within(row).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(row).getByRole('button', { name: 'Click again to delete' }))
    await waitFor(() => expect(within(row).queryByRole('alert')).not.toBeInTheDocument())
  })

  it('should pick up a download started elsewhere', async () => {
    vi.mocked(window.ghostAPI.llamaCppList).mockResolvedValue({
      installed: [],
      downloads: [{ id: 'gemma-4-e2b', downloaded: 345_540_445, total: 3_455_404_448 }],
    })
    render(<BuiltInModels selectedModel="" onUse={vi.fn()} />)
    const row = screen.getByTestId('builtin-gemma-4-e2b')
    expect(await within(row).findByText(/10% of/)).toBeInTheDocument()
  })
})
