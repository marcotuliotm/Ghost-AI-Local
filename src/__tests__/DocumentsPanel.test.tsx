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
    expect(await screen.findByText('No documents yet.')).toBeInTheDocument()
  })
})
