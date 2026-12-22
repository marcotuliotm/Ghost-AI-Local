import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// "Hide from screen sharing" (Settings > Privacy, on by default) must cover
// every window of the app, not only the main one. The screenshot crop
// overlay is a full-screen window above everything: if a call or a
// recording could see it, it would reveal Ghost AI to the other side.

const root = join(__dirname, '..', '..', 'src-tauri')
const src = join(root, 'src')
const rust = readdirSync(src).filter(n => n.endsWith('.rs')).map(name => ({ name, text: readFileSync(join(src, name), 'utf8') }))
const code = (text: string) => text.replace(/\/\/.*$/gm, '')

describe('windows hidden from screen capture', () => {
  it('windows declared in the config start hidden from capture', () => {
    for (const file of ['tauri.conf.json', 'tauri.macos.conf.json']) {
      const windows = JSON.parse(readFileSync(join(root, file), 'utf8')).app.windows as { label: string, contentProtected?: boolean }[]
      for (const w of windows) expect(w.contentProtected, `${file}: ${w.label}`).toBe(true)
    }
  })

  it('every window built at run time follows the setting', () => {
    const builders = rust.flatMap(f => (code(f.text).match(/WebviewWindowBuilder::new\([^]*?\.build\(\)/g) ?? []).map(b => ({ name: f.name, b })))
    expect(builders.length).toBeGreaterThan(0)
    for (const { name, b } of builders) {
      expect(b, name).toMatch(/\.content_protected\(!state\.shown_to_capture\.load\(Ordering::Relaxed\)\)/)
    }
  })

  it('the windows start hidden until the settings turn it off', () => {
    const desktop = code(rust.find(f => f.name === 'desktop.rs')!.text)
    // DesktopState derives Default, so the flag starts false (hidden)
    expect(desktop).toMatch(/#\[derive\(Default\)\]\s*pub struct DesktopState \{[^}]*shown_to_capture: AtomicBool,/)
  })

  it('the setting applies to all open windows and later crop overlays', () => {
    const desktop = code(rust.find(f => f.name === 'desktop.rs')!.text)
    expect(desktop).toMatch(/pub fn set_hidden_from_capture\(app: &AppHandle, hidden: bool\) \{\s*app\.state::<DesktopState>\(\)\.shown_to_capture\.store\(!hidden, Ordering::Relaxed\);\s*for window in app\.webview_windows\(\)\.values\(\) \{\s*let _ = window\.set_content_protected\(hidden\);/)
    const main = code(rust.find(f => f.name === 'main.rs')!.text)
    expect(main).toMatch(/WindowAction::ContentProtection \{ value \} => \{\s*desktop::set_hidden_from_capture\(&app, value\);/)
    // Nothing else toggles one window alone
    const direct = rust.filter(f => f.name !== 'desktop.rs' && /set_content_protected/.test(code(f.text))).map(f => f.name)
    expect(direct).toEqual([])
  })
})
