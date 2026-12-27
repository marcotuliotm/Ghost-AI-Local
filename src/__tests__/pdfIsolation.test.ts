import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

// PDFs come from other people and the parser can overflow the stack or use up
// the memory, so it only ever runs in a worker process (src-tauri/src/pdf.rs).

const src = join(__dirname, '..', '..', 'src-tauri', 'src')
const code = (name: string) => readFileSync(join(src, name), 'utf8').replace(/\/\/.*$/gm, '')

describe('PDF isolation', () => {
  it('only pdf.rs calls the PDF parser, inside the worker', () => {
    const users = readdirSync(src).filter(n => n.endsWith('.rs') && /pdf_extract|lopdf/.test(code(n)))
    expect(users).toEqual(['pdf.rs'])
    expect(code('pdf.rs').match(/pdf_extract::/g)).toHaveLength(1)
    expect(code('pdf.rs')).toMatch(/fn read_and_write\(\)[^]*?pdf_extract::[^]*?\n\}/)
  })

  it('main runs the worker before anything else', () => {
    expect(code('main.rs')).toMatch(/fn main\(\) \{\s*if std::env::args_os\(\)\.nth\(1\)\.is_some_and\(\|a\| a == ghost_ai::pdf::WORKER_ARG\) \{\s*ghost_ai::pdf::worker\(\);/)
  })
})
