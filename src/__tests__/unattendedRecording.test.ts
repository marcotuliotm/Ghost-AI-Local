import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// The microphone and the call are captured in Rust, so a recording would go
// on after the page that shows it (and its Stop button) crashed or reloaded.
// The macOS part doesn't compile on Linux/CI: this keeps the wiring in place.

const main = readFileSync(join(__dirname, '..', '..', 'src-tauri', 'src', 'main.rs'), 'utf8').replace(/\/\/.*$/gm, '')
const body = (signature: string) => {
  const start = main.indexOf(signature)
  expect(start, signature).toBeGreaterThan(-1)
  return main.slice(start, main.indexOf('\n}\n', start))
}

describe('no recording without a page that shows it', () => {
  it('stops capture, pending audio and replies', () => {
    const stop = body('fn stop_unattended(')
    expect(stop).toContain('.listening.lock().unwrap().take()')
    expect(stop).toContain('pipeline.discard()')
    expect(stop).toContain('capture.stop()')
    expect(stop).toMatch(/streams\.lock\(\)\.unwrap\(\)\.values\(\)[^]*store\(true/)
  })

  it('runs whenever the main page loads again', () => {
    expect(body('fn unattended_guard')).toMatch(/label\(\) == "main" && payload\.event\(\) == tauri::webview::PageLoadEvent::Started/)
    expect(main).toContain('.plugin(unattended_guard(stop_unattended))')
  })

  it('runs when the page process dies, before showing the page again', () => {
    expect(main).toMatch(/#\[cfg\(target_os = "macos"\)\]\s*let builder = builder\.on_web_content_process_terminate\(page_process_died\);/)
    const died = body('fn page_process_died(')
    expect(died.indexOf('stop_unattended(')).toBeGreaterThan(-1)
    expect(died.indexOf('stop_unattended(')).toBeLessThan(died.indexOf('.reload()'))
  })
})
