import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage } from '../types'
import { NOT_RECORDING, type RecordingInfo } from '../hooks/useNativeAudioGraph'
import { formatDuration } from '../lib/transcript'
import { Markdown } from './Markdown'

interface CompactViewProps {
  messages: ChatMessage[]
  isStreaming: boolean
  // The recording running in the hidden overlay
  recording?: RecordingInfo
  onExpand: () => void
  // Label of the compact-mode shortcut ("Cmd+Shift+M")
  shortcutLabel: string
}

/**
 * Compact mode: a small card showing only the latest suggestion, sitting over
 * the call. The card lets clicks through to the window underneath; the toolbar
 * (drag handle + expand) turns the mouse back on while hovered. Recording and
 * Auto/Questions keep running in the hidden overlay, so the toolbar says
 * whether there is a recording and the card shows its error.
 */
export function CompactView({ messages, isStreaming, recording = NOT_RECORDING, onExpand, shortcutLabel }: CompactViewProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const latest = useMemo(() => [...messages].reverse().find(m => m.role === 'assistant'), [messages])

  // Click-through while compact; the main process restores the mouse on exit
  useEffect(() => {
    window.ghostAPI.setIgnoreMouse(true)
    return () => window.ghostAPI.setIgnoreMouse(false)
  }, [])

  // Follow the end of a streaming reply (the card can't be scrolled by hand)
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight
  }, [latest?.content, latest?.thinking])

  const interactive = {
    onMouseEnter: () => window.ghostAPI.setIgnoreMouse(false),
    onMouseLeave: () => window.ghostAPI.setIgnoreMouse(true),
  }

  const thinkingTail = latest?.isStreaming && !latest.content && latest.thinking
    ? latest.thinking.trim().split('\n').slice(-2).join(' ')
    : ''

  return (
    <div className="w-full h-full flex flex-col glass overflow-hidden animate-fade-in" data-testid="compact-view">
      <div className="flex items-center gap-1.5 pl-3 pr-1.5 h-7 border-b border-ghost-border no-drag" {...interactive}>
        <div className="drag-region flex-1 h-full flex items-center gap-1.5 min-w-0" title="Drag to move">
          <div className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${isStreaming ? 'bg-ghost-accent animate-pulse-dot' : 'bg-ghost-success'}`} />
          <span className="text-subhead text-ghost-text-muted truncate">
            {isStreaming ? 'Thinking...' : 'Latest suggestion'}
          </span>
        </div>
        <RecordingStatus recording={recording} />
        <button
          onClick={onExpand}
          className="p-1 rounded hover:bg-ghost-fill-strong transition-colors"
          title={`Expand (${shortcutLabel})`}
          aria-label="Expand"
        >
          <svg className="w-3 h-3 text-ghost-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4" />
          </svg>
        </button>
      </div>

      {recording.error && (
        <p role="alert" className="px-3 py-1 border-b border-ghost-border text-subhead text-ghost-warning-text line-clamp-3 break-words">
          {recording.error}
        </p>
      )}

      <div ref={bodyRef} className="flex-1 overflow-hidden px-3 py-2 response-content text-body leading-relaxed break-words">
        {latest?.content ? (
          <Markdown text={latest.content} />
        ) : thinkingTail ? (
          <p className="text-callout text-ghost-text-muted italic">{thinkingTail}</p>
        ) : (
          <p className="text-callout text-ghost-text-tertiary">
            {recording.startedAt !== null
              ? 'Suggestions appear here. Use Questions, Auto or the shortcuts — recording keeps running.'
              : `Suggestions appear here. To get them from a conversation, expand (${shortcutLabel}) and start recording.`}
          </p>
        )}
      </div>
    </div>
  )
}

// "● 12:34" while recording, amber when the capture reported a problem
function RecordingStatus({ recording: { startedAt, error } }: { recording: RecordingInfo }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (startedAt === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt])

  if (error) {
    return (
      <span className="flex items-center gap-1 flex-shrink-0 text-subhead text-ghost-warning-text">
        <span className="w-1.5 h-1.5 flex-shrink-0 rounded-full bg-ghost-warning" />
        Recording problem
      </span>
    )
  }
  if (startedAt === null) {
    return <span className="flex-shrink-0 text-subhead text-ghost-text-tertiary">Not recording</span>
  }
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return (
    <span className="flex items-center gap-1 flex-shrink-0 text-subhead text-ghost-error-text">
      <span className="w-1.5 h-1.5 flex-shrink-0 rounded-full bg-ghost-error animate-pulse-dot" />
      Recording
      <span className="tabular-nums">{formatDuration(seconds)}</span>
    </span>
  )
}
