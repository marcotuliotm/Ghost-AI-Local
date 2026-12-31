import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AudioCapture } from '../components/AudioCapture'
import { nativeAudio, segment } from './fixtures'

// Phrases arrive from Rust already labeled (speaker, question, echo
// retraction; diarize.rs has the clustering and echo tests). Here: what the
// UI does with those labels, and what it tells Rust.

const settings = {
  selectedModel: 'llama.cpp/gemma-4-E4B-it.Q4_K_M',
  transcriptionInterval: 10,
  speakerThreshold: 0.85,
}

beforeEach(() => {
  window.ghostAPI.whisperStatus = vi.fn().mockResolvedValue({ status: 'ready' })
  window.ghostAPI.embedLoad = vi.fn().mockResolvedValue({ status: 'ready' })
})

const say = (channel: 'mic' | 'system', text: string, extra: Parameters<typeof segment>[2] = {}) =>
  act(() => nativeAudio().emit(segment(channel, text, extra)))

async function startRecording(source: 'System' | 'Both', { speakers = true } = {}) {
  fireEvent.click(await screen.findByText(source))
  if (speakers) {
    fireEvent.click(screen.getByText('Speakers'))
    await waitFor(() => expect(window.ghostAPI.embedLoad).toHaveBeenCalled())
  }
  fireEvent.click(screen.getByTitle(/Transcribe/))
  await waitFor(() => expect(nativeAudio().start).toHaveBeenCalled())
}

const renderCapture = (props: Partial<Parameters<typeof AudioCapture>[0]> = {}) =>
  render(<AudioCapture onTranscription={vi.fn()} onSummarize={vi.fn()} onSummarizePT={vi.fn()} isConnected settings={settings} {...props} />)

describe('AudioCapture speaker model download', () => {
  it('should download the speaker model only after the user clicks Download', async () => {
    window.ghostAPI.embedLoad = vi.fn()
      .mockResolvedValueOnce({ status: 'missing' })
      .mockResolvedValueOnce({ status: 'ready' })
    renderCapture({ onTranscriptChange: vi.fn() })
    fireEvent.click(await screen.findByText('System'))
    fireEvent.click(screen.getByText('Speakers'))

    const download = await screen.findByText('Download')
    expect(window.ghostAPI.embedLoad).toHaveBeenCalledTimes(1)
    expect(window.ghostAPI.embedLoad).toHaveBeenCalledWith(false)

    fireEvent.click(download)
    await waitFor(() => expect(window.ghostAPI.embedLoad).toHaveBeenLastCalledWith(true))
    await waitFor(() => expect(screen.queryByText('Download')).not.toBeInTheDocument())
  })
})

describe('AudioCapture speakers, questions and echo', () => {
  it('should tell the native pipeline when Speakers is on and how strict it is', async () => {
    const { rerender } = renderCapture()
    await waitFor(() => expect(nativeAudio().setSpeakers).toHaveBeenLastCalledWith(false, 0.85))
    fireEvent.click(await screen.findByText('Speakers'))
    await waitFor(() => expect(nativeAudio().setSpeakers).toHaveBeenLastCalledWith(true, 0.85))
    rerender(<AudioCapture onTranscription={vi.fn()} onSummarize={vi.fn()} onSummarizePT={vi.fn()} isConnected settings={{ ...settings, speakerThreshold: 0.7 }} />)
    await waitFor(() => expect(nativeAudio().setSpeakers).toHaveBeenLastCalledWith(true, 0.7))
  })

  it('should show the labels and let the user rename them', async () => {
    const onTranscriptChange = vi.fn()
    renderCapture({ onTranscriptChange })
    await startRecording('System')
    say('system', 'Welcome everyone to the meeting.', { speaker: 'A' })
    say('system', 'Thanks, glad to be here.', { speaker: 'B' })
    expect(onTranscriptChange).toHaveBeenLastCalledWith('A: Welcome everyone to the meeting.\nB: Thanks, glad to be here.', ['A', 'B'])

    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    const input = screen.getByLabelText('Name for speaker A')
    fireEvent.change(input, { target: { value: 'Maria' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByRole('button', { name: 'Maria' })).toBeInTheDocument()
    expect(onTranscriptChange).toHaveBeenLastCalledWith('Maria: Welcome everyone to the meeting.\nB: Thanks, glad to be here.', ['Maria', 'B'])

    // An empty name restores the label
    fireEvent.click(screen.getByRole('button', { name: 'Maria' }))
    const again = screen.getByLabelText('Name for speaker A')
    fireEvent.change(again, { target: { value: '' } })
    fireEvent.keyDown(again, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'A' })).toBeInTheDocument()
  })

  it('should rename a speaker who spoke more than once, even while they keep talking', async () => {
    const onTranscriptChange = vi.fn()
    renderCapture({ onTranscriptChange })
    await startRecording('System')
    say('system', 'Hi, I am the host.', { speaker: 'A' })
    say('system', 'Hello there.', { speaker: 'B' })
    say('system', 'Let us begin.', { speaker: 'A' })

    // A has two chips; clicking the first opens one input, and it stays open
    fireEvent.click(screen.getAllByRole('button', { name: 'A' })[0])
    const input = screen.getByLabelText('Name for speaker A')
    expect(screen.getAllByLabelText('Name for speaker A')).toHaveLength(1)
    fireEvent.change(input, { target: { value: 'Ana' } })

    // A keeps talking while the name is being typed
    say('system', 'First item is the budget.', { speaker: 'A' })
    await screen.findByText(/First item is the budget/)
    expect(screen.getByLabelText('Name for speaker A')).toHaveValue('Ana')

    fireEvent.keyDown(screen.getByLabelText('Name for speaker A'), { key: 'Enter' })
    expect(screen.getAllByRole('button', { name: 'Ana' })).toHaveLength(2)
    expect(onTranscriptChange).toHaveBeenLastCalledWith(
      'Ana: Hi, I am the host.\nB: Hello there.\nAna: Let us begin. First item is the budget.', ['Ana', 'B'])
  })

  it('should merge two speakers when one gets the name of the other', async () => {
    const onTranscriptChange = vi.fn()
    renderCapture({ onTranscriptChange })
    await startRecording('System')
    // B and C are the same guest, split by the voice clustering
    say('system', 'Welcome.', { speaker: 'A' })
    say('system', 'Thanks for having me.', { speaker: 'B' })
    say('system', 'It is great to be here.', { speaker: 'C' })
    say('system', 'Shall we start?', { speaker: 'A' })

    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    fireEvent.change(screen.getByLabelText('Name for speaker B'), { target: { value: 'Maria' } })
    fireEvent.keyDown(screen.getByLabelText('Name for speaker B'), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'C' }))
    fireEvent.change(screen.getByLabelText('Name for speaker C'), { target: { value: 'maria' } })
    fireEvent.keyDown(screen.getByLabelText('Name for speaker C'), { key: 'Enter' })

    // Rust folds C's voice into B, so the guest's next phrases come as B
    expect(nativeAudio().mergeSpeakers).toHaveBeenCalledWith('C', 'B')
    expect(screen.queryByRole('button', { name: 'C' })).not.toBeInTheDocument()
    expect(screen.getByText('Thanks for having me. It is great to be here.')).toBeInTheDocument()
    say('system', 'Sure, go ahead.', { speaker: 'B' })
    expect(onTranscriptChange).toHaveBeenLastCalledWith(
      'A: Welcome.\nMaria: Thanks for having me. It is great to be here.\nA: Shall we start?\nMaria: Sure, go ahead.', ['A', 'Maria'])
  })

  it('should cancel a rename with Esc', async () => {
    renderCapture()
    await startRecording('System')
    say('system', 'Hello from the call.', { speaker: 'A' })
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    const input = screen.getByLabelText('Name for speaker A')
    fireEvent.change(input, { target: { value: 'Bob' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'A' })).toBeInTheDocument()
  })

  it('should suggest a reply as soon as the other side asks a question, once per cooldown', async () => {
    const onTranscription = vi.fn()
    renderCapture({ onTranscription })
    await startRecording('System')
    fireEvent.click(screen.getByText('Questions'))

    say('system', 'Our budget is about ten thousand.', { speaker: 'A' })
    expect(onTranscription).not.toHaveBeenCalled()

    say('system', 'Can you deliver by Friday?', { speaker: 'A', question: true })
    expect(onTranscription).toHaveBeenCalledWith('A: Can you deliver by Friday?')
    // The rest of the same question, split into a second phrase
    say('system', 'Or next week?', { speaker: 'A', question: true })
    expect(onTranscription).toHaveBeenCalledTimes(1)
  })

  it('should not answer questions when the mode is off', async () => {
    const onTranscription = vi.fn()
    renderCapture({ onTranscription })
    await startRecording('System', { speakers: false })
    say('system', 'Can you deliver by Friday?', { question: true })
    await screen.findByText('Can you deliver by Friday?')
    expect(onTranscription).not.toHaveBeenCalled()
  })

  it('should retract a mic echo that was shown before the system audio', async () => {
    const onTranscriptChange = vi.fn()
    renderCapture({ onTranscriptChange })
    await startRecording('Both')
    say('mic', 'let us review the roadmap now', { speaker: 'You' })
    await screen.findByText('let us review the roadmap now')
    say('system', "Let's review the roadmap now.", { speaker: 'A', retract: 'let us review the roadmap now' })
    expect(screen.queryByText('let us review the roadmap now')).toBeNull()
    expect(onTranscriptChange).toHaveBeenLastCalledWith("A: Let's review the roadmap now.", ['A'])
  })

  it('should start over in Rust when the transcript is cleared', async () => {
    renderCapture()
    await startRecording('System')
    say('system', 'Hello from the call.', { speaker: 'A' })
    fireEvent.click(screen.getByText('Clear'))
    // The first click only arms the button
    expect(nativeAudio().reset).not.toHaveBeenCalled()
    expect(screen.getByText('Hello from the call.')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Clear?'))
    expect(nativeAudio().reset).toHaveBeenCalled()
    expect(screen.queryByText('Hello from the call.')).toBeNull()
  })
})

describe('AudioCapture new recording over a transcript', () => {
  async function recordAndStop() {
    await startRecording('System', { speakers: false })
    say('system', 'Hello from the call.')
    fireEvent.click(await screen.findByTitle('Stop'))
    return screen.findByTitle(/Transcribe/)
  }

  it('should start the first recording with one click', async () => {
    renderCapture()
    await startRecording('System', { speakers: false })
    expect(nativeAudio().start).toHaveBeenCalledTimes(1)
  })

  it('should ask for a second click before replacing the transcript', async () => {
    renderCapture()
    const record = await recordAndStop()
    fireEvent.click(record)
    // The first click only arms the button
    expect(nativeAudio().start).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status')).toHaveTextContent('Click again to replace the transcript')
    expect(screen.getByText('Hello from the call.')).toBeInTheDocument()

    fireEvent.click(screen.getByTitle('Click again to replace the transcript'))
    await screen.findByTitle('Stop')
    expect(nativeAudio().start).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Hello from the call.')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('should keep the transcript when the button loses focus', async () => {
    renderCapture()
    const record = await recordAndStop()
    fireEvent.click(record)
    fireEvent.blur(record)
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(record)
    expect(nativeAudio().start).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Hello from the call.')).toBeInTheDocument()
  })

  it('should record with one click after the transcript is cleared', async () => {
    renderCapture()
    const record = await recordAndStop()
    fireEvent.click(screen.getByText('Clear'))
    fireEvent.click(screen.getByText('Clear?'))
    fireEvent.click(record)
    await waitFor(() => expect(nativeAudio().start).toHaveBeenCalledTimes(2))
  })
})

describe('AudioCapture Coach', () => {
  it('should send only what the user said (mic), with Speakers off too', async () => {
    const onCoach = vi.fn()
    renderCapture({ onCoach })
    await startRecording('Both', { speakers: false })
    say('system', 'How was your weekend?')
    expect(screen.getByText('Coach')).toBeDisabled()
    say('mic', 'It were great, thanks')
    say('system', 'Nice to hear.')
    say('mic', 'I have went to the beach')
    fireEvent.click(screen.getByText('Coach'))
    expect(onCoach).toHaveBeenCalledWith('It were great, thanks\nI have went to the beach')
  })

  it('should leave out a mic phrase retracted as echo', async () => {
    const onCoach = vi.fn()
    renderCapture({ onCoach })
    await startRecording('Both')
    say('mic', 'I agree with you', { speaker: 'You' })
    say('mic', 'see you on monday', { speaker: 'You' })
    say('system', 'see you on monday', { speaker: 'A', retract: 'see you on monday' })
    fireEvent.click(screen.getByText('Coach'))
    expect(onCoach).toHaveBeenCalledWith('I agree with you')
  })
})

// jsdom has no layout, so this guards the classes: at the minimum window width
// with a large font, Save / Clear and the Auto interval were cut off the window
describe('AudioCapture in a narrow window', () => {
  it('should wrap the controls and the transcript actions instead of cutting them off', async () => {
    renderCapture({ onNotes: vi.fn(), onCoach: vi.fn() })
    await startRecording('Both', { speakers: false })
    await say('mic', 'We start on Monday.')

    const actions = await screen.findByTestId('transcript-actions')
    expect(actions).toHaveClass('flex-wrap', 'whitespace-nowrap')
    expect(actions).toContainElement(screen.getByText('Clear'))
    const controls = screen.getByTestId('audio-controls')
    expect(controls).toHaveClass('flex-wrap')
    expect(controls).toContainElement(screen.getByText('Auto'))
  })
})
