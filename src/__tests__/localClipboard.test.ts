import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installLocalCopy } from '../platform/localCopy'

// Copied text must stay on this Mac: the general clipboard is shared with the
// user's other Apple devices (Universal Clipboard) unless it is written with
// NSPasteboardContentsCurrentHostOnly, which only the Rust side can do.

const root = join(__dirname, '..', '..')
const read = (...path: string[]) => readFileSync(join(root, ...path), 'utf8')

describe('copying selected text', () => {
  const copyText = vi.fn<(text: string) => Promise<boolean>>()
  const execCommand = vi.fn()
  let uninstall: () => void

  beforeEach(() => {
    copyText.mockReset().mockResolvedValue(true)
    execCommand.mockReset()
    Object.assign(document, { execCommand })
    uninstall = installLocalCopy(copyText)
  })
  afterEach(() => {
    uninstall()
    window.getSelection()?.removeAllRanges()
    document.body.innerHTML = ''
  })

  const fire = (type: 'copy' | 'cut', target: Element) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    return event
  }
  const field = (value: string, start: number, end: number) => {
    const el = document.createElement('textarea')
    document.body.append(el)
    el.value = value
    el.focus()
    el.setSelectionRange(start, end)
    return el
  }

  it('copies selected page text natively instead of through the WebView', () => {
    const p = document.createElement('p')
    p.textContent = 'You: the budget is secret'
    document.body.append(p)
    window.getSelection()!.selectAllChildren(p)
    expect(fire('copy', p).defaultPrevented).toBe(true)
    expect(copyText).toHaveBeenCalledWith('You: the budget is secret')
  })

  it('copies only the selected part of a text field', () => {
    expect(fire('copy', field('hello world', 6, 11)).defaultPrevented).toBe(true)
    expect(copyText).toHaveBeenCalledWith('world')
  })

  it('leaves the clipboard alone when nothing is selected', () => {
    const el = field('hello', 2, 2)
    fire('copy', el)
    fire('cut', el)
    expect(copyText).not.toHaveBeenCalled()
  })

  it('does not fall back to the WebView copy when the native one fails', async () => {
    copyText.mockRejectedValue(new Error('no clipboard'))
    expect(fire('copy', field('hello', 0, 5)).defaultPrevented).toBe(true)
  })

  it('cuts after the text reached the clipboard', async () => {
    expect(fire('cut', field('hello', 0, 5)).defaultPrevented).toBe(true)
    expect(execCommand).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalledWith('delete'))
    expect(copyText).toHaveBeenCalledWith('hello')
  })

  it('keeps the text when a cut could not be copied, or the selection changed', async () => {
    copyText.mockResolvedValueOnce(false)
    const el = field('hello', 0, 5)
    fire('cut', el)
    await Promise.resolve()
    await Promise.resolve()
    fire('cut', el)
    el.setSelectionRange(0, 1)
    await new Promise(r => setTimeout(r))
    expect(execCommand).not.toHaveBeenCalled()
  })
})

describe('local clipboard wiring', () => {
  it('is installed in the main window', () => {
    expect(read('src', 'main.tsx')).toMatch(/installLocalCopy\(window\.ghostAPI\.copyText\)/)
  })

  it('writes the macOS clipboard for this Mac only', () => {
    const macos = read('src-tauri', 'src', 'macos.rs')
    expect(macos).toMatch(/CURRENT_HOST_ONLY: usize = 1 << 0/)
    expect(macos).toMatch(/prepareForNewContentsWithOptions: CURRENT_HOST_ONLY/)
    expect(macos).not.toMatch(/clearContents/)
    // The clipboard plugin (shared with other devices on a Mac) is for other systems only
    expect(read('src-tauri', 'src', 'main.rs')).toMatch(
      /#\[cfg\(target_os = "macos"\)\]\s*return ghost_ai::macos::copy_text_local\(&text\);\s*#\[cfg\(not\(target_os = "macos"\)\)\]\s*app\.clipboard\(\)/,
    )
  })
})
