import { useState, useRef, useEffect, useCallback, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { ChatMessage, ModelInfo, Settings } from '../types'
import { ChatInput } from './ChatInput'
import { MessageBubble } from './MessageBubble'
import { AudioCapture } from './AudioCapture'
import { useTranscriptContext } from '../hooks/useTranscriptContext'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useConfirmClick } from '../hooks/useConfirmClick'
import { useSessionHistory } from '../hooks/useSessionHistory'
import type { SendMessageOptions } from '../hooks/useGhostAI'
import type { RecordingInfo } from '../hooks/useNativeAudioGraph'
import { usageRatio, type ContextUsage } from '../lib/context'
import { isReasoningActive } from '../lib/llamacpp'
import { fillSuggestReplyPrompt, getActivePreset } from '../lib/presets'
import { buildSpeechCoachRequest } from '../lib/coach'
import { buildMeetingNotesRequest, normalizeNotesMarkdown, notesDocument, notesLanguage } from '../lib/notes'
import { fileStamp, suggestFilename } from '../lib/filename'
import { DEFAULT_SHORTCUTS, formatAccelerator, isMacPlatform, type ShortcutAction } from '../lib/shortcuts'
import { modelDisplayName } from '../lib/llamacpp'

// Close a dropdown when clicking outside of it, or with Esc
function useClickOutside(ref: RefObject<HTMLElement>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [ref, open, close])
}

interface OverlayProps {
  messages: ChatMessage[]
  isStreaming: boolean
  isConnected: boolean
  models: ModelInfo[]
  settings: Settings
  settingsLoaded?: boolean
  // The saved settings couldn't be read and the defaults are in use
  settingsDamaged?: boolean
  dismissSettingsDamaged?: () => void
  connectionError?: string | null
  queuedCount?: number
  stopGeneration?: () => void
  // Prompt size of the last request (title-bar indicator)
  contextUsage?: ContextUsage | null
  // Switch to the compact card
  onCompact?: () => void
  // The recording started, stopped or has a problem
  onRecordingChange?: (recording: RecordingInfo) => void
  // Open the documents panel (local retrieval)
  onOpenDocuments?: () => void
  // Open the session history panel
  onOpenHistory?: () => void
  // A global shortcut needs the chat while another view may cover it
  onShowChat?: (shortcut: 'focusInput' | 'screenshot') => void
  sendMessage: (content: string, screenshot?: string, options?: SendMessageOptions) => void
  askSuggestion: (context: string) => void
  analyzeScreenshot: () => void
  analyzeScreenshotCrop: () => void
  clearChat: () => void
  updateSettings: (settings: Partial<Settings>) => void
  onOpenSettings: () => void
  // Open Settings at the model downloads
  onOpenModels?: () => void
  // Look for a usable model again, after connectionError
  checkConnection?: () => Promise<boolean>
  onOpenHelp: () => void
}

export function Overlay({
  messages,
  isStreaming,
  isConnected,
  models,
  settings,
  settingsLoaded = true,
  settingsDamaged = false,
  dismissSettingsDamaged,
  connectionError = null,
  queuedCount = 0,
  stopGeneration,
  contextUsage = null,
  onCompact,
  onRecordingChange,
  onOpenDocuments,
  onOpenHistory,
  onShowChat,
  sendMessage,
  analyzeScreenshot,
  analyzeScreenshotCrop,
  clearChat,
  updateSettings,
  onOpenSettings,
  onOpenModels = onOpenSettings,
  checkConnection,
  onOpenHelp,
}: OverlayProps) {
  const [isSaving, setIsSaving] = useState(false)
  const [showModelMenu, setShowModelMenu] = useState(false)
  const [showPresetMenu, setShowPresetMenu] = useState(false)
  const [currentTranscript, setCurrentTranscript] = useState('')
  // Speakers in the transcript as displayed (custom names applied): notes owners
  const [transcriptSpeakers, setTranscriptSpeakers] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const modelMenuRef = useRef<HTMLDivElement>(null)
  const presetMenuRef = useRef<HTMLDivElement>(null)
  // Transcript context (running summary + recent verbatim), built per request
  // Whether the chat model will reason: its thinking needs room in the window
  const reasoning = isReasoningActive(settings.reasoning, settings.selectedModel, models)
  const { getContext: getTranscriptContext } = useTranscriptContext(currentTranscript, settings, isConnected, reasoning)
  // Supplies the Suggest reply template and the quick actions (useGhostAI uses its system prompt)
  const activePreset = getActivePreset(settings)
  // Session history (opt-in): saved only while Settings > Privacy allows it
  useSessionHistory({
    enabled: settingsLoaded && settings.saveSessions,
    messages,
    transcript: currentTranscript,
    model: settings.selectedModel,
    preset: activePreset.name,
    llm: isConnected ? { contextLength: settings.contextLength } : null,
  })
  // Labels for the configured global shortcuts ("Cmd+Shift+S")
  const isMac = isMacPlatform()
  const keys = (action: ShortcutAction) =>
    formatAccelerator(settings.shortcuts?.[action] ?? DEFAULT_SHORTCUTS[action], isMac)

  const closeModelMenu = useCallback(() => setShowModelMenu(false), [])
  const closePresetMenu = useCallback(() => setShowPresetMenu(false), [])
  useClickOutside(modelMenuRef, showModelMenu, closeModelMenu)
  useClickOutside(presetMenuRef, showPresetMenu, closePresetMenu)

  // The chat follows the newest message until the user scrolls up to read
  // something earlier. Whatever the user asks for goes back to the end;
  // Auto and Questions replies don't.
  const { scrollRef, contentRef, following, scrollToBottom, onScroll } = useStickToBottom(messages)
  const sendFromUser = useCallback<OverlayProps['sendMessage']>((...args) => {
    scrollToBottom()
    sendMessage(...args)
  }, [scrollToBottom, sendMessage])

  // Clearing the chat can't be undone (and stops a reply in progress): second click confirms
  const { isArmed, confirm, cancel } = useConfirmClick()
  const clearArmed = isArmed('chat') && messages.length > 0
  const clearLabel = clearArmed ? 'Click again to clear the chat' : 'Clear chat'

  // Focus input on shortcut
  useEffect(() => {
    const removeFocusListener = window.ghostAPI.onFocusInput(() => {
      // A hidden field can't take the focus: show the chat first
      flushSync(() => onShowChat?.('focusInput'))
      inputRef.current?.focus()
    })
    return () => removeFocusListener()
  }, [onShowChat])

  // Handle screenshot event from global shortcut
  useEffect(() => {
    const removeScreenshotListener = window.ghostAPI.onScreenshotCaptured((dataUrl: string) => {
      onShowChat?.('screenshot')
      // Use the already-captured screenshot directly, don't capture again
      sendFromUser('Analyze this screenshot and tell me what is happening. Give suggestions if it is a conversation, code, or presentation.', dataUrl)
    })
    return () => removeScreenshotListener()
  }, [sendFromUser, onShowChat])

  // Save conversation to .txt file
  const handleSaveConversation = useCallback(async () => {
    if (messages.length === 0 || isSaving) return

    setIsSaving(true)
    try {
      // Format conversation as text
      const now = new Date()
      const { date: dateStr, time: timeStr } = fileStamp(now)

      const chatText = messages
        .filter(m => m.role !== 'system')
        .map(m => {
          const role = m.role === 'user' ? 'User' : 'Ghost AI'
          return `[${role}]\n${m.content}\n`
        })
        .join('\n---\n\n')

      const fullContent = `Ghost AI - Conversation Log\nDate: ${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} ${timeStr}\nModel: ${settings.selectedModel}\n\n${'='.repeat(50)}\n\n${chatText}`

      // Ask the model for a short filename from the conversation
      let suggestedName = `conversation_${dateStr}_${timeStr}`
      if (isConnected) {
        const summary = messages
          .filter(m => m.role !== 'system')
          .slice(0, 6)
          .map(m => m.content.slice(0, 100))
          .join(' ')
        const aiName = await suggestFilename(settings, summary, 'conversation')
        if (aiName) suggestedName = `${aiName}_${dateStr}`
      }

      await window.ghostAPI.saveConversation({
        content: fullContent,
        suggestedName: `${suggestedName}.txt`,
        format: 'txt',
      })
    } finally {
      setIsSaving(false)
    }
  }, [messages, settings, isConnected, isSaving])

  const handleTranscriptChange = useCallback((text: string, speakers: string[] = []) => {
    setCurrentTranscript(text)
    setTranscriptSpeakers(prev => (prev.join('\u0000') === speakers.join('\u0000') ? prev : speakers))
  }, [])

  // Meeting notes from the transcript context (summary + recent verbatim),
  // trimmed to the prompt budget, written in the conversation's language.
  // Sent without chat history; the reply is tagged so its bubble offers Save .md.
  const handleGenerateNotes = useCallback(() => {
    const language = notesLanguage(settings.whisperModel, settings.transcriptionLanguage)
    const request = buildMeetingNotesRequest(getTranscriptContext(), settings.contextLength, language, transcriptSpeakers, reasoning)
    if (!request.context) return
    sendFromUser(request.prompt, undefined, {
      context: request.context,
      systemPrompt: request.systemPrompt,
      standalone: true,
      kind: 'notes',
    })
  }, [getTranscriptContext, settings.contextLength, settings.whisperModel, settings.transcriptionLanguage, transcriptSpeakers, sendFromUser, reasoning])

  // Speech coach: a grammar review of the user's own phrases (mic), standalone
  // so the chat history and documents stay out of it.
  const handleCoach = useCallback((speech: string) => {
    const request = buildSpeechCoachRequest(speech, settings.contextLength, reasoning)
    if (!request.context) return
    sendFromUser(request.prompt, undefined, {
      context: request.context,
      systemPrompt: request.systemPrompt,
      standalone: true,
    })
  }, [settings.contextLength, sendFromUser, reasoning])

  const handleSaveNotes = useCallback(async (markdown: string) => {
    const now = new Date()
    const { date, time } = fileStamp(now)
    let suggestedName = `meeting_notes_${date}_${time}`
    if (isConnected) {
      const aiName = await suggestFilename(settings, normalizeNotesMarkdown(markdown).slice(0, 500), 'meeting')
      if (aiName) suggestedName = `notes_${aiName}_${date}`
    }
    await window.ghostAPI.saveConversation({
      content: notesDocument(markdown, { date: now, model: settings.selectedModel, preset: activePreset.name }),
      suggestedName: `${suggestedName}.md`,
      format: 'md',
    })
  }, [isConnected, settings, activePreset.name])

  const statusLabel = isConnected
    ? `Ghost AI: ${modelDisplayName(settings.selectedModel)} ready`
    : 'Ghost AI: no model loaded'

  return (
    <div className="w-full h-full flex flex-col glass overflow-hidden animate-fade-in">
      {/* Toolbar (macOS 27 style) — left padding clears the native traffic lights */}
      <div className="toolbar">
        <div className="toolbar-lead flex items-center gap-2">
          <div
            className={`w-2 h-2 rounded-full flex-shrink-0 ${isConnected ? 'bg-ghost-success' : 'bg-ghost-error'} animate-pulse-dot`}
            role="img"
            aria-label={statusLabel}
            title={statusLabel}
          />
          {/* Window title with the model as subtitle, as in macOS toolbars.
              Hidden when the window is too narrow (the dot's tooltip keeps it) */}
          <div className="toolbar-title flex flex-col min-w-0 leading-tight">
            <span className="text-body font-semibold text-ghost-text whitespace-nowrap">Ghost AI</span>
            {isConnected && (
              <span className="text-footnote text-ghost-text-muted truncate" title={settings.selectedModel}>
                {modelDisplayName(settings.selectedModel)}
              </span>
            )}
          </div>
          {contextUsage && <ContextMeter usage={contextUsage} />}
        </div>

        <div className="flex items-center gap-1 flex-shrink-0 no-drag">
          <div className="tool-group">
          {/* Compact mode */}
          {onCompact && (
            <button
              onClick={onCompact}
              className="tool-btn"
              title={`Compact mode (${keys('compactMode')})`}
              aria-label={`Compact mode (${keys('compactMode')})`}
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5" />
              </svg>
            </button>
          )}

          {/* Documents */}
          {onOpenDocuments && (
            <button
              onClick={onOpenDocuments}
              className="tool-btn"
              title="Documents"
              aria-label="Documents"
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
              </svg>
            </button>
          )}

          {/* Session history */}
          {onOpenHistory && (
            <button
              onClick={onOpenHistory}
              className="tool-btn"
              title="Session history"
              aria-label="Session history"
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </button>
          )}

          </div>
          <div className="tool-group">
          {/* Preset switcher */}
          <div className="relative" ref={presetMenuRef}>
            <button
              onClick={() => setShowPresetMenu(prev => !prev)}
              aria-haspopup="menu"
              aria-expanded={showPresetMenu}
              className="tool-btn"
              title={`Change preset (${activePreset.name})`}
              aria-label={`Change preset (${activePreset.name})`}
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
              </svg>
            </button>

            {showPresetMenu && (
              <div className="absolute right-0 mt-1 w-44 max-h-64 overflow-y-auto popover rounded-lg z-50 py-1" role="menu" aria-label="Presets">
                {settings.presets.map(preset => (
                  <button
                    key={preset.id}
                    role="menuitem"
                    onClick={() => {
                      updateSettings({ activePresetId: preset.id })
                      setShowPresetMenu(false)
                    }}
                    className={`w-full text-left px-3 py-1.5 text-callout hover:bg-ghost-fill-strong transition-colors flex items-center gap-2 ${
                      preset.id === activePreset.id ? 'text-ghost-accent' : 'text-ghost-text-muted'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${preset.id === activePreset.id ? 'bg-ghost-accent' : 'bg-transparent'}`} />
                    <span className="truncate">{preset.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Model switcher */}
          <div className="relative" ref={modelMenuRef}>
            <button
              onClick={() => setShowModelMenu(prev => !prev)}
              aria-haspopup="menu"
              aria-expanded={showModelMenu}
              className="tool-btn"
              title="Change model"
              aria-label="Change model"
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
              </svg>
            </button>

            {showModelMenu && (
              <div className="absolute right-0 mt-1 w-44 max-h-64 overflow-y-auto popover rounded-lg z-50 py-1" role="menu" aria-label="Models">
                {models.length === 0 && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      setShowModelMenu(false)
                      onOpenModels()
                    }}
                    className="w-full text-left px-3 py-1.5 text-callout text-ghost-accent hover:bg-ghost-fill-strong transition-colors"
                  >
                    Download a model…
                  </button>
                )}
                {models.map(model => (
                  <button
                    key={model.name}
                    role="menuitem"
                    onClick={() => {
                      updateSettings({ selectedModel: model.name })
                      setShowModelMenu(false)
                    }}
                    className={`w-full text-left px-3 py-1.5 text-callout hover:bg-ghost-fill-strong transition-colors flex items-center gap-2 ${
                      model.name === settings.selectedModel ? 'text-ghost-accent' : 'text-ghost-text-muted'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${model.name === settings.selectedModel ? 'bg-ghost-accent' : 'bg-transparent'}`} />
                    <span className="truncate" title={model.name}>{modelDisplayName(model.name)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          </div>
          <div className="tool-group">
          {/* Screenshot full */}
          <button
            onClick={() => {
              scrollToBottom()
              analyzeScreenshot()
            }}
            className="tool-btn"
            title={`Capture full screen (${keys('screenshot')})`}
            aria-label={`Capture full screen (${keys('screenshot')})`}
          >
            <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>

          {/* Screenshot crop */}
          <button
            onClick={() => {
              scrollToBottom()
              analyzeScreenshotCrop()
            }}
            className="tool-btn"
            title={`Capture screen region (${keys('cropScreenshot')})`}
            aria-label={`Capture screen region (${keys('cropScreenshot')})`}
          >
            <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 3v4M3 7h4m10 0h4M17 3v4M7 17v4M3 17h4m10 0h4m-4-14v14H7V3" />
            </svg>
          </button>

          </div>
          <div className="tool-group">
          {/* Save conversation */}
          <button
            onClick={handleSaveConversation}
            disabled={messages.length === 0 || isSaving}
            className="tool-btn"
            title="Save conversation to .txt"
            aria-label="Save conversation to .txt"
          >
            {isSaving ? (
              <svg className="text-ghost-accent animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            ) : (
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
              </svg>
            )}
          </button>

          {/* Clear chat */}
          <div className="relative flex">
            <button
              onClick={() => confirm('chat', clearChat)}
              onBlur={cancel}
              disabled={messages.length === 0}
              className={`tool-btn ${clearArmed ? 'tool-btn-danger' : ''}`}
              title={clearLabel}
              aria-label={clearLabel}
            >
              <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
            {clearArmed && (
              <div
                className="absolute right-0 top-full mt-1 px-2.5 py-1 popover rounded-lg z-50 text-callout text-ghost-error-text whitespace-nowrap pointer-events-none"
                role="status"
              >
                Click again to clear
              </div>
            )}
          </div>

          </div>
          <div className="tool-group">
          {/* Settings */}
          <button
            onClick={onOpenSettings}
            className="tool-btn"
            title="Settings"
            aria-label="Settings"
          >
            <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>

          {/* Help */}
          <button
            onClick={onOpenHelp}
            className="tool-btn"
            title="Help - Shortcuts & buttons"
            aria-label="Help - Shortcuts & buttons"
          >
            <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </button>
          </div>
        </div>
      </div>

      {settingsDamaged && (
        <div className="mx-3 mt-2 bg-ghost-error/20 rounded-lg px-3 py-2 text-callout flex items-start gap-2">
          <p className="flex-1 text-ghost-error-text" role="alert">
            Your settings file was damaged, so the default settings are in use: sessions aren&apos;t saved and the
            window is hidden from screen sharing. Check Settings. The old file was kept as settings.damaged.json.
          </p>
          <button
            onClick={dismissSettingsDamaged}
            className="px-2.5 py-0.5 rounded-full bg-ghost-fill-strong text-ghost-text hover:bg-ghost-fill transition-colors no-drag"
          >
            OK
          </button>
        </div>
      )}

      {/* Messages Area */}
      <div className="relative flex-1 min-h-0">
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto px-3 py-2" data-testid="chat-scroll">
          {messages.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full text-center px-4">
              <div className="text-2xl mb-3 opacity-40">👻</div>
              <p className="text-body text-ghost-text-muted mb-1">
                Ghost AI - Local Anonymous Assistant
              </p>
              <p className="text-callout text-ghost-text-tertiary mb-3">
                Everything runs on this machine. No data leaves it.
              </p>
              {!isConnected && (
                <ModelNotice error={connectionError} onDownload={onOpenModels} onRetry={checkConnection} />
              )}
              <div className="mt-3 space-y-1.5 text-subhead text-ghost-text-tertiary w-full max-w-[220px]">
                <div className="flex justify-between">
                  <span>Show/Hide overlay</span>
                  <kbd className="bg-ghost-fill-strong px-1 py-0.5 rounded font-mono text-footnote">{keys('toggleOverlay')}</kbd>
                </div>
                <div className="flex justify-between">
                  <span>Capture screenshot</span>
                  <kbd className="bg-ghost-fill-strong px-1 py-0.5 rounded font-mono text-footnote">{keys('screenshot')}</kbd>
                </div>
                <div className="flex justify-between">
                  <span>Focus input</span>
                  <kbd className="bg-ghost-fill-strong px-1 py-0.5 rounded font-mono text-footnote">{keys('focusInput')}</kbd>
                </div>
              </div>
            </div>
          )}

          <div ref={contentRef} className="space-y-2">
            {messages.map(msg => (
              <MessageBubble key={msg.id} message={msg} onSaveNotes={handleSaveNotes} />
            ))}
          </div>
        </div>
        {!following && messages.length > 0 && (
          <button
            onClick={scrollToBottom}
            className="absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1 px-2.5 py-1 rounded-full popover text-subhead font-medium text-ghost-text hover:text-ghost-accent transition-colors no-drag"
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 5v14m0 0l7-7m-7 7l-7-7" />
            </svg>
            Jump to latest
          </button>
        )}
      </div>

      {/* Quick Actions */}
      {messages.length > 0 && !isStreaming && activePreset.quickActions.length > 0 && (
        <div className="px-3 py-1 flex gap-1 overflow-x-auto no-drag">
          {activePreset.quickActions.map((action, i) => (
            <QuickAction
              key={`${i}-${action.label}`}
              label={action.label}
              onClick={() => sendFromUser(action.prompt, undefined, { context: getTranscriptContext() })}
            />
          ))}
        </div>
      )}

      {/* Audio Capture */}
      <div className="px-3 py-1.5 border-t border-ghost-border no-drag">
          <AudioCapture
            onTranscription={(text, manual) => {
              // sendMessage ignores requests while a reply is streaming; tell
              // AudioCapture so Auto mode retries this text on its next tick.
              if (isStreaming) return false
              // `text` is only the new/recent excerpt; the rest of the
              // conversation rides along as transcript context.
              const send = manual ? sendFromUser : sendMessage
              send(fillSuggestReplyPrompt(activePreset.suggestReplyPrompt, text), undefined, { context: getTranscriptContext() })
            }}
            onSummarize={() => {
              // Summaries come from the transcript alone: earlier summaries in the
              // chat would only repeat it and fill the context window
              sendFromUser('Summarize the conversation transcript into clear bullet points with the key topics discussed.', undefined, { context: getTranscriptContext(), standalone: true })
            }}
            onSummarizePT={() => {
              sendFromUser('Summarize the conversation transcript into a bullet-point list of the key topics, where each topic has a short bold title followed by a brief explanation of what was said about it. Write everything in Brazilian Portuguese (pt-BR), regardless of the original language. Provide ONLY the list, nothing else.', undefined, { context: getTranscriptContext(), standalone: true })
            }}
            onNotes={handleGenerateNotes}
            onCoach={handleCoach}
            onTranscriptChange={handleTranscriptChange}
            onRecordingChange={onRecordingChange}
            isConnected={isConnected}
            canLoadWhisper={settingsLoaded}
            settings={settings}
          />
      </div>

      {/* Input */}
      <ChatInput
        ref={inputRef}
        onSend={(content) => {
          // Any live transcript goes along as context, not inside the message
          sendFromUser(content, undefined, { context: getTranscriptContext() })
        }}
        onStop={stopGeneration}
        focusShortcut={keys('focusInput')}
        queuedCount={queuedCount}
        isStreaming={isStreaming}
        isConnected={isConnected}
      />
    </div>
  )
}

// Welcome screen without a usable model: the button that fixes it. A missing
// model is a step to take, not a failure; only a real error is red.
function ModelNotice({ error, onDownload, onRetry }: {
  error: string | null
  onDownload: () => void
  onRetry?: () => Promise<boolean>
}) {
  const [checking, setChecking] = useState(false)
  const retry = async () => {
    if (!onRetry) return
    setChecking(true)
    try {
      await onRetry()
    } finally {
      setChecking(false)
    }
  }

  if (error) {
    return (
      <div className="bg-ghost-error/20 rounded-lg px-3 py-2 text-callout flex flex-col items-center gap-1.5">
        <p className="text-ghost-error-text" role="alert">{error}</p>
        {onRetry && (
          <button
            onClick={retry}
            disabled={checking}
            className="px-2.5 py-0.5 rounded-full bg-ghost-fill-strong text-ghost-text hover:bg-ghost-fill transition-colors disabled:opacity-40 no-drag"
          >
            {checking ? 'Checking...' : 'Try again'}
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="bg-ghost-fill border border-ghost-border rounded-xl px-4 py-3 text-callout flex flex-col items-center gap-2 max-w-[300px]">
      <p className="text-ghost-text">No model downloaded yet. Ghost AI needs one to answer.</p>
      <button
        onClick={onDownload}
        className="px-3 py-1 rounded-full bg-ghost-accent hover:bg-ghost-accent-hover text-body text-white transition-colors no-drag"
      >
        Download a model
      </button>
    </div>
  )
}

// How full the prompt was on the last request: a thin bar that turns amber,
// then red, as the context window fills up (older chat starts being dropped).
function ContextMeter({ usage }: { usage: ContextUsage }) {
  const ratio = usageRatio(usage)
  const pct = Math.min(100, Math.round(ratio * 100))
  const color = ratio >= 0.9 ? 'bg-ghost-error' : ratio >= 0.7 ? 'bg-ghost-warning' : 'bg-ghost-accent'
  const fmt = (n: number) => n.toLocaleString('en-US')
  const dropped = usage.droppedMessages > 0
    ? ` ${usage.droppedMessages} older message${usage.droppedMessages === 1 ? ' was' : 's were'} left out to fit.`
    : ''
  return (
    <div
      className="flex-shrink-0 w-8 h-1 rounded-full bg-ghost-fill-strong overflow-hidden"
      role="meter"
      aria-label="Context used by the last request"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      title={`Last request: ~${fmt(usage.promptTokens)} of ${fmt(usage.budget)} prompt tokens (${fmt(usage.contextLength)}-token context window).${dropped}`}
    >
      <div className={`h-full ${color}`} style={{ width: `${pct}%` }} />
    </div>
  )
}

function QuickAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="flex-shrink-0 px-2 py-0.5 rounded-full text-subhead bg-ghost-accent/20 text-ghost-accent hover:bg-ghost-accent/30 transition-colors no-drag"
    >
      {label}
    </button>
  )
}
