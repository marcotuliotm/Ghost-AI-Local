import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { DocumentsPanel } from '../components/DocumentsPanel'
import type { DocumentInfo } from '../lib/rag'

const doc = (over: Partial<DocumentInfo> = {}): DocumentInfo => ({
  id: 'd1', name: 'cv.pdf', ext: 'pdf', size: 52_000, addedAt: 0, enabled: true, chunkCount: 12, ...over,
})

const setup = () => render(<DocumentsPanel onBack={vi.fn()} />)

describe('DocumentsPanel', () => {
  it('should list documents with their size and excerpts', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [doc(), doc({ id: 'd2', name: 'job.md', chunkCount: 1 })] })
    setup()
    expect(await screen.findByText('cv.pdf')).toBeInTheDocument()
    expect(screen.getByText('51 KB · 12 excerpts')).toBeInTheDocument()
    expect(screen.getByText('51 KB · 1 excerpt')).toBeInTheDocument()
  })

  it('should say why saved documents could not be opened instead of "No documents yet"', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [], problem: 'Your saved documents file is damaged' })
    setup()
    expect(await screen.findByRole('alert')).toHaveTextContent('Your saved documents file is damaged')
    expect(screen.queryByText('No documents yet.')).not.toBeInTheDocument()
  })

  it('should add documents through the file picker and show errors', async () => {
    window.ghostAPI.docsAdd = vi.fn().mockResolvedValue({ added: [doc()], errors: [{ name: 'scan.pdf', error: 'No text found' }] })
    window.ghostAPI.docsList = vi.fn().mockResolvedValueOnce({ docs: [] }).mockResolvedValue({ docs: [doc()] })
    setup()
    fireEvent.click(screen.getByText('Add'))
    expect(await screen.findByText('cv.pdf')).toBeInTheDocument()
    expect(window.ghostAPI.docsAdd).toHaveBeenCalledWith()
    expect(screen.getByRole('alert')).toHaveTextContent('scan.pdf: No text found')
  })

  it('should turn documents off and remove them', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [doc()] })
    window.ghostAPI.docsSetEnabled = vi.fn().mockResolvedValue({ docs: [doc({ enabled: false })] })
    window.ghostAPI.docsRemove = vi.fn().mockResolvedValue({ docs: [] })
    setup()
    fireEvent.click(await screen.findByLabelText('Use cv.pdf'))
    await waitFor(() => expect(screen.getByLabelText('Use cv.pdf')).not.toBeChecked())
    expect(window.ghostAPI.docsSetEnabled).toHaveBeenCalledWith('d1', false)
    fireEvent.click(screen.getByTitle('Remove cv.pdf'))
    expect(window.ghostAPI.docsRemove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Click again to remove'))
    expect(await screen.findByText('No documents yet.')).toBeInTheDocument()
    expect(window.ghostAPI.docsRemove).toHaveBeenCalledWith('d1')
  })

  it('should disarm Remove when the button loses focus', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [doc()] })
    window.ghostAPI.docsRemove = vi.fn().mockResolvedValue({ docs: [] })
    setup()
    const button = await screen.findByLabelText('Remove cv.pdf')
    fireEvent.click(button)
    expect(button).toHaveTextContent('Click again to remove')
    fireEvent.blur(button)
    expect(button).toHaveTextContent('×')
    fireEvent.click(button)
    expect(window.ghostAPI.docsRemove).not.toHaveBeenCalled()
  })

  it('should show an error when turning a document off or removing it fails', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [doc()] })
    window.ghostAPI.docsSetEnabled = vi.fn().mockRejectedValue(new Error('disk full'))
    window.ghostAPI.docsRemove = vi.fn().mockRejectedValue('not found')
    setup()
    fireEvent.click(await screen.findByLabelText('Use cv.pdf'))
    expect(await screen.findByRole('alert')).toHaveTextContent("cv.pdf: couldn't turn off: disk full")
    expect(screen.getByLabelText('Use cv.pdf')).toBeChecked()
    fireEvent.click(screen.getByTitle('Remove cv.pdf'))
    fireEvent.click(screen.getByText('Click again to remove'))
    expect(await screen.findByText("cv.pdf: couldn't remove: not found")).toBeInTheDocument()
    expect(screen.getByText('cv.pdf')).toBeInTheDocument()
  })

  it('should show an error when adding fails', async () => {
    window.ghostAPI.docsList = vi.fn().mockResolvedValue({ docs: [] })
    window.ghostAPI.docsAdd = vi.fn().mockRejectedValue(new Error('picker closed'))
    setup()
    fireEvent.click(screen.getByText('Add'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't add documents: picker closed")
    expect(screen.getByText('Add')).not.toBeDisabled()
  })
})
