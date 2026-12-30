import { render, screen, fireEvent, act } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { CompactView } from '../components/CompactView'
import type { RecordingInfo } from '../hooks/useNativeAudioGraph'
import type { ChatMessage } from '../types'

const msg = (role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: Math.random().toString(), role, content, timestamp: Date.now(), ...extra })

describe('CompactView', () => {
  it('should show only the latest suggestion', async () => {
    window.ghostAPI.markdownRender = vi.fn().mockResolvedValue('<p>Say <strong>yes</strong> to Friday</p>')
    render(<CompactView
      messages={[msg('user', 'q1'), msg('assistant', 'Old answer'), msg('user', 'q2'), msg('assistant', 'Say **yes** to Friday')]}
      isStreaming={false} onExpand={vi.fn()} shortcutLabel="Cmd+Shift+M"
    />)
    expect((await screen.findByText('yes')).tagName).toBe('STRONG')
    expect(window.ghostAPI.markdownRender).toHaveBeenCalledWith('Say **yes** to Friday')
    expect(screen.queryByText('Old answer')).toBeNull()
    expect(screen.queryByText('q2')).toBeNull()
  })

  it('should show a hint before the first suggestion and the reasoning tail while thinking', () => {
    const { rerender } = render(<CompactView messages={[]} isStreaming={false} onExpand={vi.fn()} shortcutLabel="Cmd+Shift+M" />)
    expect(screen.getByText(/Suggestions appear here/)).toBeInTheDocument()
    rerender(<CompactView
      messages={[msg('assistant', '', { isStreaming: true, thinking: 'line 1\nline 2\nweighing the deadline' })]}
      isStreaming={true} onExpand={vi.fn()} shortcutLabel="Cmd+Shift+M"
    />)
    expect(screen.getByText('line 2 weighing the deadline')).toBeInTheDocument()
    expect(screen.getByText('Thinking...')).toBeInTheDocument()
  })

  it('should let clicks through except over its toolbar', () => {
    const { unmount } = render(<CompactView messages={[]} isStreaming={false} onExpand={vi.fn()} shortcutLabel="Cmd+Shift+M" />)
    expect(window.ghostAPI.setIgnoreMouse).toHaveBeenLastCalledWith(true)
    const expand = screen.getByTitle('Expand (Cmd+Shift+M)')
    fireEvent.mouseEnter(expand.parentElement!)
    expect(window.ghostAPI.setIgnoreMouse).toHaveBeenLastCalledWith(false)
    fireEvent.mouseLeave(expand.parentElement!)
    expect(window.ghostAPI.setIgnoreMouse).toHaveBeenLastCalledWith(true)
    unmount()
    expect(window.ghostAPI.setIgnoreMouse).toHaveBeenLastCalledWith(false)
  })

  describe('recording status', () => {
    const card = (recording?: RecordingInfo) =>
      <CompactView messages={[]} isStreaming={false} recording={recording} onExpand={vi.fn()} shortcutLabel="Cmd+Shift+M" />

    afterEach(() => vi.useRealTimers())

    it('should say when nothing is being recorded and how to start', () => {
      render(card())
      expect(screen.getByText('Not recording')).toBeInTheDocument()
      expect(screen.getByText(/expand \(Cmd\+Shift\+M\) and start recording/)).toBeInTheDocument()
      expect(screen.queryByText(/recording keeps running/)).toBeNull()
    })

    it('should count the recording time, including what passed before the card opened', () => {
      vi.useFakeTimers()
      render(card({ startedAt: Date.now() - 65_000, error: '' }))
      expect(screen.getByText('1:05')).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(2000) })
      expect(screen.getByText('1:07')).toBeInTheDocument()
      expect(screen.getByText(/recording keeps running/)).toBeInTheDocument()
    })

    it('should show a capture error instead of claiming that it records', () => {
      render(card({ startedAt: Date.now(), error: 'The stream stopped. It keeps stopping: press Stop, then start again.' }))
      expect(screen.getByRole('alert')).toHaveTextContent('press Stop, then start again')
      expect(screen.getByText('Recording problem')).toBeInTheDocument()
      expect(screen.queryByText('0:00')).toBeNull()
    })
  })

  it('should expand', () => {
    const onExpand = vi.fn()
    render(<CompactView messages={[]} isStreaming={false} onExpand={onExpand} shortcutLabel="Cmd+Shift+M" />)
    fireEvent.click(screen.getByTitle('Expand (Cmd+Shift+M)'))
    expect(onExpand).toHaveBeenCalled()
  })
})
