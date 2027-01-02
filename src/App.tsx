import { useState, useEffect, useCallback, useRef } from 'react'
import { Overlay } from './components/Overlay'
import { SettingsPanel } from './components/Settings'
import { HelpPanel } from './components/HelpPanel'
import { CompactView } from './components/CompactView'
import { Onboarding } from './components/Onboarding'
import { DocumentsPanel } from './components/DocumentsPanel'
import { HistoryPanel } from './components/HistoryPanel'
import { useGhostAI } from './hooks/useGhostAI'
import { NOT_RECORDING, type RecordingInfo } from './hooks/useNativeAudioGraph'
import { formatAccelerator, isMacPlatform } from './lib/shortcuts'

// 'models' is Settings scrolled to the model downloads
type View = 'overlay' | 'settings' | 'models' | 'help' | 'compact' | 'onboarding' | 'documents' | 'history'

const isSettings = (view: View) => view === 'settings' || view === 'models'

export default function App() {
  const [view, setView] = useState<View>('overlay')
  const [recording, setRecording] = useState<RecordingInfo>(NOT_RECORDING)
  const ghostAI = useGhostAI()
  const { settingsLoaded, settings, updateSettings } = ghostAI

  useEffect(() => {
    document.documentElement.style.setProperty('--ghost-font-size', `${settings.fontSize}px`)
  }, [settings.fontSize])

  // Apply the saved opacity at startup and whenever it changes. Without this the
  // default (0.9) only took effect after the user touched the Settings slider.
  useEffect(() => {
    window.ghostAPI.setOpacity(settings.opacity)
  }, [settings.opacity])

  // Hide the overlay from screen sharing (Settings > Privacy, on by default)
  useEffect(() => {
    window.ghostAPI.setContentProtection(settings.hideFromScreenShare)
  }, [settings.hideFromScreenShare])

  // First run: guided setup once the stored settings say it hasn't been done.
  // Only from the start screen — a late load must not pull the user out of a
  // panel they already opened.
  useEffect(() => {
    if (settingsLoaded && !settings.onboardingCompleted) setView(v => (v === 'overlay' ? 'onboarding' : v))
  }, [settingsLoaded, settings.onboardingCompleted])

  // The window shrinks to the compact card while that view is shown
  const isCompact = view === 'compact'
  useEffect(() => {
    window.ghostAPI.setCompactMode(isCompact)
  }, [isCompact])

  // What the compact card was opened over. Expanding goes back to Settings and
  // the setup, which aren't finished until the user says so; the rest to the chat.
  const behindCompact = useRef<View>('overlay')
  useEffect(() => {
    if (!isCompact) behindCompact.current = view
  }, [view, isCompact])

  const toggleCompact = useCallback(() => {
    setView(v => {
      if (v !== 'compact') return 'compact'
      const behind = behindCompact.current
      return isSettings(behind) || behind === 'onboarding' ? behind : 'overlay'
    })
  }, [])
  const panel = isCompact ? behindCompact.current : view

  useEffect(() => {
    const removeSettingsListener = window.ghostAPI.onOpenSettings(() => setView('settings'))
    const removeCompactListener = window.ghostAPI.onToggleCompact(toggleCompact)
    return () => {
      removeSettingsListener()
      removeCompactListener()
    }
  }, [toggleCompact])

  const finishOnboarding = useCallback(() => {
    updateSettings({ onboardingCompleted: true })
    setView('overlay')
  }, [updateSettings])

  return (
    <div className="w-full h-full">
      {/* Always mounted (hidden in other views) so recording, Auto and
          Questions keep running in compact mode and Settings */}
      <div className={view === 'overlay' ? 'w-full h-full' : 'hidden'}>
        <Overlay
          {...ghostAI}
          onOpenSettings={() => setView('settings')}
          onOpenModels={() => setView('models')}
          onOpenHelp={() => setView('help')}
          onCompact={toggleCompact}
          onRecordingChange={setRecording}
          onOpenDocuments={() => setView('documents')}
          onOpenHistory={() => setView('history')}
        />
      </div>
      {view === 'compact' && (
        <CompactView
          messages={ghostAI.messages}
          isStreaming={ghostAI.isStreaming}
          recording={recording}
          onExpand={toggleCompact}
          shortcutLabel={formatAccelerator(settings.shortcuts.compactMode, isMacPlatform())}
        />
      )}
      {view === 'onboarding' && (
        <Onboarding
          connectionError={ghostAI.connectionError}
          models={ghostAI.models}
          settings={settings}
          updateSettings={updateSettings}
          checkConnection={ghostAI.checkConnection}
          onDone={finishOnboarding}
        />
      )}
      {view === 'documents' && (
        <DocumentsPanel
          onBack={() => setView('overlay')}
        />
      )}
      {view === 'history' && (
        <HistoryPanel
          settings={settings}
          updateSettings={updateSettings}
          onBack={() => setView('overlay')}
        />
      )}
      {/* Stays mounted (hidden) under the compact card: its edits are local until Save */}
      {isSettings(panel) && (
        <div className={isCompact ? 'hidden' : 'w-full h-full'}>
          <SettingsPanel
            settings={settings}
            models={ghostAI.models}
            onUpdateSettings={updateSettings}
            onBack={() => setView('overlay')}
            onRefreshModels={ghostAI.fetchModels}
            showModels={panel === 'models'}
            shortcutErrors={ghostAI.shortcutErrors}
          />
        </div>
      )}
      {view === 'help' && (
        <HelpPanel
          onBack={() => setView('overlay')}
          shortcuts={settings.shortcuts}
          onRunSetup={() => setView('onboarding')}
        />
      )}
    </div>
  )
}
