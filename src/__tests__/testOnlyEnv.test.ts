import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// The session/document encryption key must come from the Keychain in the app
// people run. `GHOST_TEST_SESSION_KEY` (a stand-in for testing on other
// systems) is read only in debug builds: otherwise anyone who can set the
// app's environment could plant a key they know and read new sessions.

const src = join(__dirname, '..', '..', 'src-tauri', 'src')
const rust = readdirSync(src).filter(n => n.endsWith('.rs')).map(name => ({ name, text: readFileSync(join(src, name), 'utf8') }))

describe('test-only environment variables', () => {
  it('the session key override is gated on debug builds', () => {
    const vault = rust.find(f => f.name === 'vault.rs')!.text
    expect(vault).toMatch(/test_key\(cfg!\(debug_assertions\), std::env::var_os\(TEST_KEY_VAR\)\)/)
    expect(vault).toMatch(/fn test_key\(debug_build: bool[^]*?if !debug_build \{\s*return None;/)
  })

  it('no other file reads GHOST_TEST_SESSION_KEY', () => {
    const readers = rust.filter(f => /GHOST_TEST_SESSION_KEY/.test(f.text.replace(/\/\/.*$/gm, ''))).map(f => f.name)
    expect(readers).toEqual(['vault.rs'])
    expect(rust.find(f => f.name === 'vault.rs')!.text.match(/var_os\("GHOST_TEST_SESSION_KEY"\)/g)).toBeNull()
  })
})
