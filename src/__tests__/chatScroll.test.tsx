import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { Overlay } from '../components/Overlay'
import type { ChatMessage } from '../types'
import { makeSettings } from './fixtures'

// Overlay talks to these through AudioCapture: one click per kind of request
vi.mock('../components/AudioCapture', () => ({
  AudioCapture: (props: { onTranscription: (text: string, manual?: boolean) => void }) => (
    <>
      <button onClick={() => props.onTranscription('A: hi')}>auto</button>
      <button onClick={() => props.onTranscription('A: hi', true)}>suggest</button>
    </>
  ),
}))

const props = {
  isStreaming: false,
  isConnected: true,
  models: [],
  settings: makeSettings({}),
  sendMessage: vi.fn(),
  askSuggestion: vi.fn(),
  analyzeScreenshot: vi.fn(),
  analyzeScreenshotCrop: vi.fn(),
  clearChat: vi.fn(),
  updateSettings: vi.fn(),
  onOpenSettings: vi.fn(),
  onOpenHelp: vi.fn(),
}

const chat = (reply: string): ChatMessage[] => [
  { id: '1', role: 'user', content: 'Question', timestamp: 0 },
  { id: '2', role: 'assistant', content: reply, timestamp: 0 },
]

// jsdom has no layout: a 200px area whose content height the test sets
function setup() {
  const view = render(<Overlay {...props} messages={chat('a')} />)
  const el = screen.getByTestId('chat-scroll')
  let height = 1000
  let top = 0
  Object.defineProperty(el, 'clientHeight', { value: 200 })
  Object.defineProperty(el, 'scrollHeight', { get: () => height })
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => { top = Math.min(v, height - 200) } })
  const update = (reply: string, newHeight: number) => {
    height = newHeight
    view.rerender(<Overlay {...props} messages={chat(reply)} />)
  }
  const scrollTo = (v: number) => {
    el.scrollTop = v
    fireEvent.scroll(el)
  }
  update('ab', 1000)
  return { el, update, scrollTo, setHeight: (h: number) => { height = h } }
}

const jump = () => screen.queryByRole('button', { name: 'Jump to latest' })

describe('chat scroll', () => {
  it('follows the reply while the user is at the end', () => {
    const { el, update } = setup()
    expect(el.scrollTop).toBe(800)
    update('abc', 1300)
    expect(el.scrollTop).toBe(1100)
    expect(jump()).toBeNull()
  })

  it('keeps the position once the user scrolls up, and Jump to latest follows again', () => {
    const { el, update, scrollTo } = setup()
    scrollTo(300)
    update('abc', 1300)
    expect(el.scrollTop).toBe(300)
    fireEvent.click(jump()!)
    expect(el.scrollTop).toBe(1100)
    expect(jump()).toBeNull()
    update('abcd', 1500)
    expect(el.scrollTop).toBe(1300)
  })

  it('follows again when the user scrolls back to the end', () => {
    const { el, update, scrollTo } = setup()
    scrollTo(300)
    scrollTo(795)
    expect(jump()).toBeNull()
    update('abc', 1300)
    expect(el.scrollTop).toBe(1100)
  })

  it('lets a slow trackpad scroll leave the end a few pixels at a time', () => {
    const { el, update, scrollTo } = setup()
    scrollTo(796)
    update('abc', 1030)
    expect(el.scrollTop).toBe(796)
    scrollTo(792)
    update('abcd', 1060)
    expect(el.scrollTop).toBe(792)
  })

  it('does not take content growing under a scroll event for the user scrolling up', () => {
    const { el, update, setHeight } = setup()
    setHeight(1200)
    fireEvent.scroll(el)
    expect(jump()).toBeNull()
    update('abc', 1300)
    expect(el.scrollTop).toBe(1100)
  })

  it('follows again once the content fits (chat cleared while scrolled to the top)', () => {
    const { el, update, scrollTo } = setup()
    scrollTo(0)
    expect(jump()).not.toBeNull()
    update('', 200)
    expect(jump()).toBeNull()
    update('abc', 900)
    expect(el.scrollTop).toBe(700)
  })

  it('goes to the end for what the user asks, not for Auto or Questions', () => {
    const { el, scrollTo } = setup()
    scrollTo(300)
    fireEvent.click(screen.getByText('auto'))
    expect(el.scrollTop).toBe(300)
    fireEvent.click(screen.getByText('suggest'))
    expect(el.scrollTop).toBe(800)
    expect(props.sendMessage).toHaveBeenCalledTimes(2)
  })
})
