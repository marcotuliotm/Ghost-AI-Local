import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { ChatInput } from '../components/ChatInput'

describe('ChatInput', () => {
  const defaultProps = {
    onSend: vi.fn(),
    isStreaming: false,
    isConnected: true,
  }

  describe('rendering', () => {
    it('should show default placeholder when connected', () => {
      render(<ChatInput {...defaultProps} />)
      expect(screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)')).toBeInTheDocument()
    })

    it('should show disconnected placeholder when not connected', () => {
      render(<ChatInput {...defaultProps} isConnected={false} />)
      expect(screen.getByPlaceholderText('No model downloaded...')).toBeInTheDocument()
    })

    it('should show streaming placeholder when streaming', () => {
      render(<ChatInput {...defaultProps} isStreaming={true} />)
      expect(screen.getByPlaceholderText('Generating response... type to queue the next one')).toBeInTheDocument()
    })

    it('should disable input when not connected', () => {
      render(<ChatInput {...defaultProps} isConnected={false} />)
      const input = screen.getByPlaceholderText('No model downloaded...')
      expect(input).toBeDisabled()
    })

    it('should keep the input usable while streaming', () => {
      render(<ChatInput {...defaultProps} isStreaming={true} />)
      expect(screen.getByPlaceholderText('Generating response... type to queue the next one')).toBeEnabled()
    })

    it('should disable submit button when input is empty', () => {
      render(<ChatInput {...defaultProps} />)
      const button = screen.getByTitle('Send')
      expect(button).toBeDisabled()
    })
  })

  describe('sending messages', () => {
    it('should call onSend with trimmed input on submit', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} />)

      const input = screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)')
      await userEvent.type(input, '  hello world  ')
      fireEvent.submit(input.closest('form')!)

      expect(onSend).toHaveBeenCalledWith('hello world')
    })

    it('should clear input after sending', async () => {
      render(<ChatInput {...defaultProps} />)

      const input = screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)') as HTMLInputElement
      await userEvent.type(input, 'hello')
      fireEvent.submit(input.closest('form')!)

      expect(input.value).toBe('')
    })

    it('should not send empty message', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} />)

      const input = screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)')
      fireEvent.submit(input.closest('form')!)

      expect(onSend).not.toHaveBeenCalled()
    })

    it('should not send whitespace-only message', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} />)

      const input = screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)')
      await userEvent.type(input, '   ')
      fireEvent.submit(input.closest('form')!)

      expect(onSend).not.toHaveBeenCalled()
    })

    it('should queue a message typed while streaming', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} onStop={vi.fn()} isStreaming={true} />)

      const input = screen.getByPlaceholderText('Generating response... type to queue the next one') as HTMLInputElement
      // Only Stop shows until there is something to queue
      expect(screen.queryByLabelText('Queue message')).toBeNull()
      await userEvent.type(input, 'next question')
      fireEvent.click(screen.getByLabelText('Queue message'))

      expect(onSend).toHaveBeenCalledWith('next question')
      expect(input.value).toBe('')
    })

    it('should not send when the queue is full', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} onStop={vi.fn()} queuedCount={3} isStreaming={true} />)

      const input = screen.getByPlaceholderText('Generating response... (3 queued, queue full)') as HTMLInputElement
      await userEvent.type(input, 'hello')
      fireEvent.submit(input.closest('form')!)

      expect(onSend).not.toHaveBeenCalled()
      expect(input.value).toBe('hello')
      expect(screen.getByTitle('Queue full')).toBeDisabled()
    })

    it('should not send when disconnected', async () => {
      const onSend = vi.fn()
      render(<ChatInput {...defaultProps} onSend={onSend} isConnected={false} />)

      const input = screen.getByPlaceholderText('No model downloaded...')
      fireEvent.change(input, { target: { value: 'hello' } })
      fireEvent.submit(input.closest('form')!)

      expect(onSend).not.toHaveBeenCalled()
    })
  })

  describe('keyboard shortcuts', () => {
    it('should clear input on Escape', async () => {
      render(<ChatInput {...defaultProps} />)

      const input = screen.getByPlaceholderText('Ask something... (Cmd+Shift+A)') as HTMLInputElement
      await userEvent.type(input, 'hello')
      expect(input.value).toBe('hello')

      fireEvent.keyDown(input, { key: 'Escape' })
      expect(input.value).toBe('')
    })
  })

  describe('stop generation', () => {
    it('should replace Send with Stop while streaming', () => {
      const onStop = vi.fn()
      render(<ChatInput onSend={vi.fn()} onStop={onStop} isStreaming={true} isConnected={true} />)
      expect(screen.queryByTitle('Send')).toBeNull()
      fireEvent.click(screen.getByTitle('Stop generating (Esc)'))
      expect(onStop).toHaveBeenCalledTimes(1)
    })

    it('should stop with Esc while streaming', () => {
      const onStop = vi.fn()
      render(<ChatInput onSend={vi.fn()} onStop={onStop} isStreaming={true} isConnected={true} />)
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onStop).toHaveBeenCalledTimes(1)
    })

    it('should not listen for Esc when idle', () => {
      const onStop = vi.fn()
      render(<ChatInput onSend={vi.fn()} onStop={onStop} isStreaming={false} isConnected={true} />)
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onStop).not.toHaveBeenCalled()
      expect(screen.getByTitle('Send')).toBeInTheDocument()
    })

    it('should show how many requests are queued', () => {
      render(<ChatInput onSend={vi.fn()} onStop={vi.fn()} queuedCount={2} isStreaming={true} isConnected={true} />)
      expect(screen.getByPlaceholderText('Generating response... type to queue the next one (2 queued)')).toBeInTheDocument()
    })

    it('should clear a draft with the first Esc without stopping the reply', async () => {
      const onStop = vi.fn()
      render(<ChatInput onSend={vi.fn()} onStop={onStop} isStreaming={true} isConnected={true} />)
      const input = screen.getByPlaceholderText('Generating response... type to queue the next one') as HTMLInputElement
      await userEvent.type(input, 'draft')

      fireEvent.keyDown(input, { key: 'Escape' })
      expect(input.value).toBe('')
      expect(onStop).not.toHaveBeenCalled()

      fireEvent.keyDown(input, { key: 'Escape' })
      expect(onStop).toHaveBeenCalledTimes(1)
    })
  })
})
