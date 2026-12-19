import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// GitHub Actions hardening: every workflow runs with a read-only token unless a
// job asks for more on purpose, and every third-party action is pinned to a
// full commit SHA, so a moved or hijacked tag can't change what CI runs.

const dir = join(__dirname, '..', '..', '.github', 'workflows')
const workflows = existsSync(dir)
  ? readdirSync(dir).filter(n => /\.ya?ml$/.test(n)).map(name => ({ name, text: readFileSync(join(dir, name), 'utf8') }))
  : []

/** Lines of the top-level `permissions:` block (or its inline value) */
function topLevelPermissions(text: string): string[] | null {
  const lines = text.split('\n')
  const start = lines.findIndex(l => /^permissions:/.test(l))
  if (start < 0) return null
  const inline = lines[start].replace(/^permissions:\s*/, '').replace(/#.*/, '').trim()
  if (inline) return [inline]
  const block: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break
    const entry = line.replace(/#.*/, '').trim()
    if (entry) block.push(entry)
  }
  return block
}

describe('GitHub Actions workflows', () => {
  it('exist', () => {
    expect(workflows.length).toBeGreaterThan(0)
  })

  it.each(workflows)('$name sets a read-only token at the top level', ({ text }) => {
    const perms = topLevelPermissions(text)
    expect(perms, 'missing top-level permissions:').not.toBeNull()
    for (const p of perms!) {
      expect(p).not.toMatch(/write|write-all|read-all/)
    }
  })

  it.each(workflows)('$name pins every action to a commit SHA', ({ text }) => {
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map(m => m[1])
    expect(uses.length).toBeGreaterThan(0)
    for (const ref of uses) {
      if (ref.startsWith('./')) continue // local action in this repository
      expect(ref, ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
    }
  })

  it.each(workflows)('$name never uses pull_request_target', ({ text }) => {
    // It runs fork code with a write token and secrets
    expect(text).not.toMatch(/pull_request_target/)
  })

  it.each(workflows)('$name does not leave the token in the checkout', ({ text }) => {
    const checkouts = text.split(/\n\s*-\s/).filter(step => /uses:\s*actions\/checkout@/.test(step))
    for (const step of checkouts) {
      expect(step).toMatch(/persist-credentials:\s*false/)
    }
  })
})
