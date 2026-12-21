import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// jsdom has no layout, so this guards the CSS: at the minimum window width
// (460px) the toolbar buttons leave ~20px for the title. Without the container
// query "Ghost AI" wrapped onto two lines and the model name shrank to "G".
const css = readFileSync(join(__dirname, '..', 'styles', 'globals.css'), 'utf8')

describe('toolbar title area', () => {
  it('is a size container that takes the room left by the buttons', () => {
    const lead = css.match(/\.toolbar-lead\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(lead).toMatch(/container-type:\s*inline-size/)
    expect(lead).toMatch(/min-width:\s*0/)
  })

  it('hides the title when it has no room for one line', () => {
    expect(css).toMatch(/@container \(max-width: \d+px\)\s*\{\s*\.toolbar-title\s*\{\s*display:\s*none;/)
  })
})
