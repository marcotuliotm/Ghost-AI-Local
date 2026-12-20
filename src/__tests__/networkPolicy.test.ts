import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// Zero-network rule: the UI never reaches the network itself. Everything goes
// through Tauri's IPC, and the Rust side opens connections for one thing only:
// model downloads from huggingface.co that the user asks for (models.rs).

const root = join(__dirname, '..', '..')
const config = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp.split(';').map(d => d.trim()).filter(Boolean).map(d => {
      const [name, ...values] = d.split(/\s+/)
      return [name, values] as [string, string[]]
    }),
  )
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.(ts|tsx)$/.test(name) ? [path] : []
  })
}

describe('network policy', () => {
  it('lets the production UI connect only to Tauri IPC', () => {
    const csp = directives(config.app.security.csp)
    expect(csp.get('default-src')).toEqual(["'none'"])
    expect(csp.get('connect-src')).toEqual(['ipc:', 'http://ipc.localhost'])
    expect(csp.get('script-src')).toEqual(["'self'"])
    expect(csp.get('base-uri')).toEqual(["'none'"])
    expect(csp.get('form-action')).toEqual(["'none'"])
    for (const [name, values] of csp) {
      for (const v of values) {
        expect(v, `${name} ${v}`).not.toMatch(/^(https?:\/\/(?!ipc\.localhost)|wss?:|\*)/)
      }
    }
  })

  it('keeps the dev CSP on this machine', () => {
    const csp = directives(config.app.security.devCsp)
    for (const [name, values] of csp) {
      for (const v of values) {
        if (/^(https?|wss?):/.test(v)) expect(v, name).toMatch(/^(https?|wss?):\/\/(127\.0\.0\.1|ipc\.localhost)(:\d+)?$/)
      }
    }
  })

  it('grants the windows no plugin capabilities beyond the core ones', () => {
    const dir = join(root, 'src-tauri', 'capabilities')
    for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
      const capability = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      // the app's own commands (allow-*) are checked in commandCapabilities.test.ts
      const plugin = (capability.permissions as string[]).filter(p => !/^allow-[a-z-]+$/.test(p))
      expect(plugin.every(p => ['core:default', 'core:window:allow-start-dragging'].includes(p)), name).toBe(true)
      expect(capability.remote, name).toBeUndefined()
    }
  })

  it('has no network API in the UI code', () => {
    const banned = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|RTCPeerConnection|importScripts)\s*\(|new\s+(WebSocket|EventSource|XMLHttpRequest|RTCPeerConnection)\b|window\.open\s*\(/
    const offenders = sourceFiles(join(root, 'src')).filter(f => banned.test(readFileSync(f, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('opens network connections in Rust only for model downloads', () => {
    const banned = /\b(reqwest|ureq|hyper|TcpStream|UdpSocket|TcpListener)\b/
    const rustDir = join(root, 'src-tauri', 'src')
    const rustFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? rustFiles(path) : name.endsWith('.rs') ? [path] : []
    })
    const offenders = rustFiles(rustDir)
      .filter(f => banned.test(readFileSync(f, 'utf8')))
      .map(f => f.slice(rustDir.length + 1))
    expect(offenders).toEqual(['models.rs'])
  })
})
