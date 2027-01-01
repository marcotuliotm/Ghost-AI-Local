import { forwardRef, useState, useCallback, useEffect } from 'react'
import { MAX_QUEUED_REQUESTS } from '../hooks/useGhostAI'

interface ChatInputProps {
  onSend: (message: string) => void
  // Stops the reply that is streaming (button + Esc)
  onStop?: () => void
  // Requests waiting for the current reply to finish
  queuedCount?: number
  // Label of the global "focus input" shortcut, shown in the placeholder
  focusShortcut?: string
  isStreaming: boolean
  isConnected: boolean
}

export const ChatInput = forwardRef<HTMLInputElement, ChatInputProps>(
  ({ onSend, onStop, queuedCount = 0, focusShortcut = 'Cmd+Shift+A', isStreaming, isConnected }, ref) => {
    const [input, setInput] = useState('')

    // Esc stops generation. The input is disabled while streaming, so listen
    // on the window instead of the field.
    useEffect(() => {
      if (!isStreaming || !onStop) return
      const handleKey = (e: KeyboardEvent) => {
        // A held Esc that just closed a panel must not stop the reply too
        if (e.key === 'Escape' && !e.repeat) onStop()
      }
      window.addEventListener('keydown', handleKey)
      return () => window.removeEventListener('keydown', handleKey)
    }, [isStreaming, onStop])

    // While a reply streams the field stays usable: what is sent then waits
    // in the queue and runs after the reply. A full queue would drop the
    // oldest request, so sending waits until there is room.
    const queueFull = isStreaming && queuedCount >= MAX_QUEUED_REQUESTS
    const canSend = !!input.trim() && isConnected && !queueFull

    const handleSubmit = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault()
        if (!canSend) return
        onSend(input.trim())
        setInput('')
      },
      [input, canSend, onSend]
    )

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key !== 'Escape') return
        if (input) {
          // First Esc clears the draft only; it does not stop the reply
          e.stopPropagation()
          setInput('')
        } else {
          e.currentTarget.blur()
        }
      },
      [input]
    )

    const placeholder = !isConnected
      ? 'No model downloaded...'
      : isStreaming
        ? queueFull
          ? `Generating response... (${queuedCount} queued, queue full)`
          : `Generating response... type to queue the next one${queuedCount > 0 ? ` (${queuedCount} queued)` : ''}`
        : `Ask something... (${focusShortcut})`

    return (
      <form
        onSubmit={handleSubmit}
        className="px-3 py-2 border-t border-ghost-border no-drag"
      >
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <input
              ref={ref}
              type="text"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              aria-label="Message"
              disabled={!isConnected}
              className={`w-full bg-ghost-fill border border-ghost-border rounded-full pl-3.5 ${isStreaming ? 'pr-8' : 'pr-3.5'} py-2 text-body text-ghost-text placeholder-ghost-text-tertiary focus:outline-none focus:border-ghost-accent focus:ring-2 focus:ring-ghost-accent/30 transition-colors disabled:opacity-40`}
              autoComplete="off"
              spellCheck={false}
            />
            {isStreaming && (
              <div className="absolute right-2 top-1/2 -translate-y-1/2">
                <div className="flex gap-0.5">
                  <div className="w-1 h-1 rounded-full bg-ghost-accent animate-pulse-dot" style={{ animationDelay: '0s' }} />
                  <div className="w-1 h-1 rounded-full bg-ghost-accent animate-pulse-dot" style={{ animationDelay: '0.3s' }} />
                  <div className="w-1 h-1 rounded-full bg-ghost-accent animate-pulse-dot" style={{ animationDelay: '0.6s' }} />
                </div>
              </div>
            )}
          </div>

          {(!isStreaming || !onStop || input.trim()) && (
            <button
              type="submit"
              disabled={!canSend}
              className="w-8 h-8 flex items-center justify-center flex-shrink-0 rounded-full bg-ghost-accent hover:bg-ghost-accent-hover disabled:opacity-30 disabled:hover:bg-ghost-accent transition-colors"
              title={isStreaming ? (queueFull ? 'Queue full' : 'Queue (runs after this reply)') : 'Send'}
              aria-label={isStreaming ? 'Queue message' : 'Send'}
            >
              <svg className="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 19V5m0 0l-7 7m7-7l7 7" />
              </svg>
            </button>
          )}
          {isStreaming && onStop && (
            <button
              type="button"
              onClick={onStop}
              className="w-8 h-8 flex items-center justify-center flex-shrink-0 rounded-full bg-ghost-error/80 hover:bg-ghost-error transition-colors"
              title="Stop generating (Esc)"
              aria-label="Stop generating"
            >
              <svg className="w-3.5 h-3.5 text-white" fill="currentColor" viewBox="0 0 24 24">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          )}
        </div>
      </form>
    )
  }
)

ChatInput.displayName = 'ChatInput'
