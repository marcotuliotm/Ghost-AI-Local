import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// Least privilege for the windows: build.rs declares every app command to
// Tauri (AppManifest::commands), so each call is checked against the calling
// window's capability. The screenshot crop overlay only reads its capture and
// returns the selection; it can't reach sessions, documents, settings, audio,
// the clipboard or downloads.

const root = join(__dirname, '..', '..')
const tauriDir = join(root, 'src-tauri')

const permission = (command: string) => `allow-${command.replace(/_/g, '-')}`

function capability(name: string): { windows: string[]; permissions: string[]; remote?: unknown } {
  return JSON.parse(readFileSync(join(tauriDir, 'capabilities', `${name}.json`), 'utf8'))
}

/** Commands registered with generate_handler! in main.rs (module paths dropped) */
function registeredCommands(): string[] {
  const main = readFileSync(join(tauriDir, 'src', 'main.rs'), 'utf8')
  const block = main.match(/generate_handler!\[([\s\S]*?)\]/)
  expect(block).not.toBeNull()
  return block![1].split(',').map(c => c.trim().split('::').pop()!).filter(Boolean)
}

/** The COMMANDS list in build.rs */
function declaredCommands(): string[] {
  const build = readFileSync(join(tauriDir, 'build.rs'), 'utf8')
  const block = build.match(/const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)
  expect(block).not.toBeNull()
  return [...block![1].matchAll(/"([a-z_]+)"/g)].map(m => m[1])
}

/** Commands a set of UI files calls with invoke('…') */
function invokedCommands(files: string[]): string[] {
  const names = new Set<string>()
  for (const f of files) {
    for (const m of readFileSync(f, 'utf8').matchAll(/invoke(?:<[^>]*>)?\(\s*['"]([a-z_]+)['"]/g)) names.add(m[1])
  }
  return [...names].sort()
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.(ts|tsx)$/.test(name) ? [path] : []
  })
}

const CROP_COMMANDS = ['crop_finish', 'crop_preview']
const cropOverlay = join(root, 'src', 'platform', 'CropOverlay.tsx')

describe('Tauri command capabilities', () => {
  it('declares every registered command to Tauri, so each call is checked', () => {
    expect(declaredCommands().sort()).toEqual(registeredCommands().sort())
  })

  it('has one capability per window', () => {
    const files = readdirSync(join(tauriDir, 'capabilities')).filter(n => n.endsWith('.json')).sort()
    expect(files).toEqual(['crop.json', 'main.json'])
    expect(capability('main').windows).toEqual(['main'])
    expect(capability('crop').windows).toEqual(['crop'])
  })

  it('gives the crop overlay only its two commands and no core APIs', () => {
    expect(capability('crop').permissions.sort()).toEqual(CROP_COMMANDS.map(permission).sort())
    expect(capability('crop').remote).toBeUndefined()
  })

  it('grants the overlay every command but the crop overlay\'s, and nothing unknown', () => {
    const own = registeredCommands().filter(c => !CROP_COMMANDS.includes(c)).map(permission)
    const granted = capability('main').permissions.filter(p => p.startsWith('allow-'))
    expect(granted.sort()).toEqual(own.sort())
  })

  it('grants each window the commands its code calls', () => {
    const mainFiles = sourceFiles(join(root, 'src')).filter(f => f !== cropOverlay)
    const mainGranted = new Set(capability('main').permissions)
    for (const c of invokedCommands(mainFiles)) expect(mainGranted.has(permission(c)), c).toBe(true)

    expect(invokedCommands([cropOverlay])).toEqual(CROP_COMMANDS)
  })
})
