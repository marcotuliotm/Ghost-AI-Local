import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// (Disabled icons, at /30, are exempt from WCAG contrast.)
// Secondary text (hints, notes under settings, the welcome screen's shortcuts)
// must stay readable on the glass: WCAG AA asks for 4.5:1 for small text.
// Fading text-ghost-text-muted with opacity-40…70 gave ~2–3.9:1, so hints use
// the text-ghost-text-tertiary token (--label-tertiary) instead.

const root = join(__dirname, '..', '..')
const css = readFileSync(join(root, 'src', 'styles', 'globals.css'), 'utf8')

type RGB = [number, number, number]

function tokens(block: string): Record<string, string> {
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]))
}

const light = tokens(css.slice(css.indexOf(':root'), css.indexOf('@media (prefers-color-scheme: dark)')))
const dark = { ...light, ...tokens(css.slice(css.indexOf('@media (prefers-color-scheme: dark)'))) }

const rgb = (value: string): RGB => value.split(/\s+/).map(Number) as RGB

function luminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrast(a: RGB, b: RGB): number {
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (hi + 0.05) / (lo + 0.05)
}

const mix = (top: RGB, bottom: RGB, alpha: number): RGB =>
  top.map((c, i) => c * alpha + bottom[i] * (1 - alpha)) as RGB

// The glass is the tint over the macOS vibrancy material. Take a fairly
// unfavorable material for each appearance (a gray light backdrop, a lifted dark one).
const BACKDROP: Record<'light' | 'dark', RGB> = { light: [229, 229, 229], dark: [58, 58, 60] }

function glass(theme: Record<string, string>, mode: 'light' | 'dark'): RGB {
  return mix(rgb(theme.tint), BACKDROP[mode], Number(theme['tint-alpha']))
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx$/.test(name) ? [path] : []
  })
}

describe('text contrast', () => {
  for (const [mode, theme] of [['light', light], ['dark', dark]] as const) {
    it(`keeps secondary and tertiary text at WCAG AA on the ${mode} glass`, () => {
      const bg = glass(theme, mode)
      expect(contrast(rgb(theme['label-secondary']), bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(rgb(theme['label-tertiary']), bg)).toBeGreaterThanOrEqual(4.5)
    })

    it(`shows why muted text faded with opacity fails on the ${mode} glass`, () => {
      const bg = glass(theme, mode)
      const faded = mix(rgb(theme['label-secondary']), bg, 0.6)
      expect(contrast(faded, bg)).toBeLessThan(4.5)
    })
  }

  // System status colors (tailwind.config.js), used as the tint behind the text
  const STATUS: Record<string, RGB> = { error: [255, 69, 59], warning: [255, 159, 10], success: [52, 199, 89] }

  for (const [mode, theme] of [['light', light], ['dark', dark]] as const) {
    for (const [name, system] of Object.entries(STATUS)) {
      it(`keeps ${name} text at WCAG AA on the ${mode} glass, on its own tint and on a button`, () => {
        const bg = glass(theme, mode)
        const text = rgb(theme[`${name}-text`])
        expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5)
        expect(contrast(text, mix(system, bg, 0.2))).toBeGreaterThanOrEqual(4.5)
        expect(contrast(text, mix(rgb(theme.surface), bg, 0.12))).toBeGreaterThanOrEqual(4.5)
      })
    }
  }

  it('never uses the raw status colors as text', () => {
    const offenders = sourceFiles(join(root, 'src')).flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ line, at: `${file.slice(root.length + 1)}:${i + 1}` }))
        .filter(({ line }) => /text-ghost-(error|warning|success)(?!-text)\b/.test(line))
        .map(({ at }) => at),
    )
    expect(offenders).toEqual([])
  })

  it('never fades muted text with opacity in the components', () => {
    const offenders = sourceFiles(join(root, 'src')).flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ line, at: `${file.slice(root.length + 1)}:${i + 1}` }))
        .filter(({ line }) => /ghost-text-muted(\/[4-7]0\b| [^"'`]*\sopacity-[1-7]0\b)/.test(line))
        .map(({ at }) => at),
    )
    expect(offenders).toEqual([])
  })
})
