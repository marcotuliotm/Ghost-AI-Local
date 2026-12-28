import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { blockSystemLookup } from '../platform/systemLookup'

// The WebView's context menu (Search with Google, Look Up, Translate, Share)
// can send transcript or reply text off this computer.

describe('system lookup of on-screen text', () => {
  let uninstall: () => void
  beforeEach(() => { uninstall = blockSystemLookup() })
  afterEach(() => {
    uninstall()
    document.body.innerHTML = ''
  })

  const add = <K extends keyof HTMLElementTagNameMap>(tag: K) => {
    const el = document.createElement(tag)
    document.body.append(el)
    return el
  }
  const blocked = (type: string, target: Element) =>
    !target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))

  it('opens no context menu on page text', () => {
    const p = add('p')
    p.textContent = 'You: the budget is secret'
    expect(blocked('contextmenu', p)).toBe(true)
  })

  it('opens no context menu on a field with text', () => {
    for (const tag of ['input', 'textarea'] as const) {
      const el = add(tag)
      el.value = 'secret'
      expect(blocked('contextmenu', el), tag).toBe(true)
    }
  })

  it('keeps the menu of an empty field, to paste into it', () => {
    expect(blocked('contextmenu', add('input'))).toBe(false)
    expect(blocked('contextmenu', add('textarea'))).toBe(false)
  })

  it('blocks it even when a component stops the event', () => {
    const p = add('p')
    p.addEventListener('contextmenu', e => e.stopPropagation())
    expect(blocked('contextmenu', p)).toBe(true)
  })

  it('blocks the Force Touch lookup', () => {
    expect(blocked('webkitmouseforcewillbegin', add('p'))).toBe(true)
  })

  it('is installed in every window before the app renders', () => {
    const main = readFileSync(join(__dirname, '..', 'main.tsx'), 'utf8')
    expect(main).toMatch(/^blockSystemLookup\(\)$/m)
    expect(main.indexOf('\nblockSystemLookup()')).toBeLessThan(main.indexOf('createRoot('))
  })
})
