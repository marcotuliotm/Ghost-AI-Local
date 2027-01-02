import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import App from '../App'
import { nativeAudio, segment } from './fixtures'

// App uses useGhostAI which calls window.ghostAPI methods on mount.
// The setup.ts file mocks all ghostAPI methods.

describe('App', () => {
  describe('startup', () => {
    it('should apply the default opacity without opening Settings', async () => {
      render(<App />)
      await waitFor(() => {
        expect(window.ghostAPI.setOpacity).toHaveBeenCalledWith(0.9)
      })
    })
  })

  describe('routing', () => {
    // An existing user, so the first-run setup doesn't open; tests wait for
    // the settings load before clicking (a slower CI machine finishes it later).
    beforeEach(() => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
    })
    const renderLoaded = async () => {
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
    }

    it('should render overlay by default', async () => {
      render(<App />)
      await waitFor(() => {
        expect(screen.getByText('Ghost AI')).toBeInTheDocument()
      })
    })

    it('should show welcome message on initial load', async () => {
      render(<App />)
      await waitFor(() => {
        expect(screen.getByText(/Local Anonymous Assistant/)).toBeInTheDocument()
      })
    })

    it('should navigate to help and back', async () => {
      await renderLoaded()
      await waitFor(() => {
        expect(screen.getByText('Ghost AI')).toBeInTheDocument()
      })

      // Click help button (? icon in title bar)
      const helpButton = screen.getByTitle('Help - Shortcuts & buttons')
      fireEvent.click(helpButton)

      // "Help" appears in both the header and as a ButtonRow label
      const helpElements = screen.getAllByText('Help')
      expect(helpElements.length).toBeGreaterThanOrEqual(1)
      expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument()

      // Click back - find the back button in the HelpPanel (not the hidden Overlay)
      // The HelpPanel back button is near the "Help" header text
      const helpHeader = helpElements.find(el => el.className.includes('font-semibold'))!
      const helpBackButton = helpHeader.closest('.flex')!.querySelector('button')!
      fireEvent.click(helpBackButton)

      await waitFor(() => {
        // Overlay should be visible again (not hidden)
        expect(screen.getByText(/Local Anonymous Assistant/)).toBeInTheDocument()
      })
    })

    it('should navigate to settings and back', async () => {
      await renderLoaded()
      await waitFor(() => {
        expect(screen.getByText('Ghost AI')).toBeInTheDocument()
      })

      // Click settings button
      const settingsButton = screen.getByTitle('Settings')
      fireEvent.click(settingsButton)

      expect(screen.getByText('Settings')).toBeInTheDocument()
      expect(screen.getByText('Built-in engine (llama.cpp)')).toBeInTheDocument()

      fireEvent.click(screen.getByLabelText('Back'))

      await waitFor(() => {
        expect(screen.getByText(/Local Anonymous Assistant/)).toBeInTheDocument()
      })
    })

    it('should open Settings at the model downloads from the welcome screen', async () => {
      window.ghostAPI.modelStatus = vi.fn().mockResolvedValue({ connected: false, models: [] })
      await renderLoaded()
      const scroll = vi.mocked(Element.prototype.scrollIntoView)
      scroll.mockClear()

      fireEvent.click(screen.getByRole('button', { name: 'Download a model' }))
      expect(screen.getByText('Settings')).toBeInTheDocument()
      expect(scroll.mock.contexts[0]).toContainElement(screen.getByTestId('builtin-models'))
    })

    it('should keep overlay mounted when on settings (hidden class)', async () => {
      render(<App />)
      await waitFor(() => {
        expect(screen.getByText('Ghost AI')).toBeInTheDocument()
      })

      const settingsButton = screen.getByTitle('Settings')
      fireEvent.click(settingsButton)

      // Overlay wrapper should exist but have 'hidden' class
      const ghostText = screen.getByText('Ghost AI')
      const overlayWrapper = ghostText.closest('.hidden')
      expect(overlayWrapper).not.toBeNull()
    })
  })

  describe('screen sharing protection', () => {
    it('should hide the overlay from screen sharing at startup', async () => {
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.setContentProtection).toHaveBeenCalledWith(true))
    })

    it('should apply a stored choice to show it', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { hideFromScreenShare: false } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.setContentProtection).toHaveBeenLastCalledWith(false))
    })
  })

  describe('first-run setup', () => {
    it('should not pull the user out of a panel when the settings load late', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ settings: null }), 50)),
      )
      render(<App />)
      fireEvent.click(screen.getByTitle('Help - Shortcuts & buttons'))
      expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument()
      await waitFor(() => expect(window.ghostAPI.settingsLoad).toHaveBeenCalled())
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument()
      expect(screen.queryByText('Welcome to Ghost AI')).toBeNull()
    })

    it('should open the setup for a new user and remember when it is done', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: null })
      render(<App />)
      expect(await screen.findByText('Welcome to Ghost AI')).toBeInTheDocument()
      fireEvent.click(screen.getByText('Skip'))
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenLastCalledWith(expect.objectContaining({ onboardingCompleted: true })))
      expect(screen.queryByText('Welcome to Ghost AI')).toBeNull()
    })

    it('should not show the setup to existing users', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { selectedModel: 'llama.cpp/gemma-4-E4B-it.Q4_K_M' } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      expect(screen.queryByText('Welcome to Ghost AI')).toBeNull()
    })

    it('should say the settings were damaged and use the private defaults, without the setup', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: null, damaged: true })
      render(<App />)
      expect(await screen.findByText(/Your settings file was damaged/)).toBeInTheDocument()
      expect(screen.queryByText('Welcome to Ghost AI')).toBeNull()
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenLastCalledWith(
        expect.objectContaining({ saveSessions: false, hideFromScreenShare: true, onboardingCompleted: true }),
      ))
      expect(window.ghostAPI.setContentProtection).not.toHaveBeenCalledWith(false)
      fireEvent.click(screen.getByText('OK'))
      expect(screen.queryByText(/Your settings file was damaged/)).toBeNull()
    })

    it('should reopen the setup from Help', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      fireEvent.click(screen.getByTitle('Help - Shortcuts & buttons'))
      fireEvent.click(screen.getByText('Run setup again'))
      expect(screen.getByText('Welcome to Ghost AI')).toBeInTheDocument()
    })
  })

  describe('compact mode', () => {
    it('should shrink to the compact card and back', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      expect(window.ghostAPI.setCompactMode).toHaveBeenLastCalledWith(false)

      fireEvent.click(screen.getByTitle('Compact mode (Cmd+Shift+M)'))
      expect(screen.getByTestId('compact-view')).toBeInTheDocument()
      expect(window.ghostAPI.setCompactMode).toHaveBeenLastCalledWith(true)

      fireEvent.click(screen.getByTitle('Expand (Cmd+Shift+M)'))
      expect(screen.queryByTestId('compact-view')).toBeNull()
      expect(window.ghostAPI.setCompactMode).toHaveBeenLastCalledWith(false)
    })

    it('should toggle from the global shortcut', async () => {
      let toggle: () => void = () => {}
      window.ghostAPI.onToggleCompact = vi.fn().mockImplementation(cb => { toggle = cb; return () => {} })
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      act(() => toggle())
      expect(screen.getByTestId('compact-view')).toBeInTheDocument()
      act(() => toggle())
      expect(screen.queryByTestId('compact-view')).toBeNull()
    })

    describe('from a panel', () => {
      let toggle: () => void = () => {}
      let openSettings: () => void = () => {}
      const renderWith = async (settings: object | null) => {
        window.ghostAPI.onToggleCompact = vi.fn().mockImplementation(cb => { toggle = cb; return () => {} })
        window.ghostAPI.onOpenSettings = vi.fn().mockImplementation(cb => { openSettings = cb; return () => {} })
        window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings })
        render(<App />)
        await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      }

      it('should go back to Settings with the unsaved edits', async () => {
        await renderWith({ onboardingCompleted: true })
        fireEvent.click(screen.getByTitle('Settings'))
        fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'My long prompt' } })

        act(() => toggle())
        expect(screen.getByTestId('compact-view')).toBeInTheDocument()
        expect(screen.getByLabelText('System prompt').closest('.hidden')).not.toBeNull()

        act(() => toggle())
        expect(screen.queryByTestId('compact-view')).toBeNull()
        const prompt = screen.getByLabelText('System prompt')
        expect(prompt).toHaveValue('My long prompt')
        expect(prompt.closest('.hidden')).toBeNull()
        expect(screen.getByText('Unsaved changes')).toBeInTheDocument()

        fireEvent.click(screen.getByText('Save'))
        await waitFor(() => expect(JSON.stringify(vi.mocked(window.ghostAPI.settingsSave).mock.lastCall)).toContain('My long prompt'))

        // Settings is closed now: the card goes back to the chat
        act(() => toggle())
        act(() => toggle())
        expect(screen.queryByLabelText('System prompt')).toBeNull()
      })

      it('should keep the edits when Settings is opened from the tray over the card', async () => {
        await renderWith({ onboardingCompleted: true })
        fireEvent.click(screen.getByTitle('Settings'))
        fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'My long prompt' } })
        act(() => toggle())
        act(() => openSettings())
        expect(screen.queryByTestId('compact-view')).toBeNull()
        expect(screen.getByLabelText('System prompt')).toHaveValue('My long prompt')
      })

      it('should go back to the unfinished setup', async () => {
        await renderWith(null)
        expect(await screen.findByText('Welcome to Ghost AI')).toBeInTheDocument()
        act(() => toggle())
        expect(screen.queryByText('Welcome to Ghost AI')).toBeNull()
        act(() => toggle())
        expect(screen.getByText('Welcome to Ghost AI')).toBeInTheDocument()
      })

      it('should go back to the chat from Help', async () => {
        await renderWith({ onboardingCompleted: true })
        fireEvent.click(screen.getByTitle('Help - Shortcuts & buttons'))
        act(() => toggle())
        act(() => toggle())
        expect(screen.queryByText('Keyboard Shortcuts')).toBeNull()
      })
    })
  })

  it('should show the recording in compact mode, its errors and its end', async () => {
    window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
    window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
    window.ghostAPI.whisperLoad = vi.fn().mockResolvedValue({ status: 'ready' })
    render(<App />)
    const record = await screen.findByTitle(/^Transcribe:/)
    await waitFor(() => expect(record).toBeEnabled())
    fireEvent.click(record)
    const stop = await screen.findByTitle('Stop')

    fireEvent.click(screen.getByTitle('Compact mode (Cmd+Shift+M)'))
    const card = within(screen.getByTestId('compact-view'))
    expect(card.getByText('Recording')).toBeInTheDocument()

    act(() => nativeAudio().emit({ type: 'error', message: 'Capture stopped' }))
    expect(card.getByRole('alert')).toHaveTextContent('Capture stopped')
    act(() => nativeAudio().emit(segment('system', 'Back again')))
    expect(card.queryByRole('alert')).toBeNull()
    expect(card.getByText('Recording')).toBeInTheDocument()

    fireEvent.click(stop)
    expect(await card.findByText('Not recording')).toBeInTheDocument()
  })

  describe('documents', () => {
    it('should open the documents panel from the title bar', async () => {
      window.ghostAPI.settingsLoad = vi.fn().mockResolvedValue({ settings: { onboardingCompleted: true } })
      render(<App />)
      await waitFor(() => expect(window.ghostAPI.settingsSave).toHaveBeenCalled())
      fireEvent.click(screen.getByTitle('Documents'))
      expect(await screen.findByText('No documents yet.')).toBeInTheDocument()
      fireEvent.click(screen.getByTitle('Back'))
      expect(screen.queryByText('No documents yet.')).toBeNull()
    })
  })
})
