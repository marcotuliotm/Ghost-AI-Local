import { memo, useEffect, useRef, useState, type MouseEvent } from 'react'

// Model output as Markdown (GFM: tables, task lists, strikethrough) with
// highlighted code. The HTML is built in Rust (src-tauri/src/markdown.rs),
// which never lets a live link, an image or raw HTML through: links become
// plain text with the URL in a tooltip, images their alt text. Until the
// first HTML arrives the reply shows as plain text.

async function copyText(text: string) {
  if (window.ghostAPI?.copyText) await window.ghostAPI.copyText(text)
  else await navigator.clipboard.writeText(text)
}

/**
 * The HTML for `text`, rendered by Rust. While a reply streams, one render is
 * in flight at a time: the newest text is rendered once it returns, and the
 * last HTML stays on screen meanwhile.
 */
function useRenderedMarkdown(text: string): string | null {
  const [html, setHtml] = useState<string | null>(null)
  const latest = useRef(text)
  const busy = useRef(false)
  const alive = useRef(true)
  latest.current = text

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (busy.current) return
    const run = (input: string) => {
      busy.current = true
      Promise.resolve()
        .then(() => window.ghostAPI.markdownRender(input))
        .then(
          out => { if (alive.current && typeof out === 'string') setHtml(out) },
          () => { /* keep the plain text or the last HTML */ },
        )
        .finally(() => {
          busy.current = false
          if (alive.current && latest.current !== input) run(latest.current)
        })
    }
    run(text)
  }, [text])

  return html
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useRenderedMarkdown(text)

  // Copy buttons on code blocks (rendered by Rust with data-copy-code)
  const handleClick = async (e: MouseEvent<HTMLDivElement>) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-copy-code]')
    if (!button) return
    const code = button.parentElement?.querySelector('pre')?.textContent ?? ''
    if (!code) return
    try {
      await copyText(code.replace(/\n$/, ''))
      button.textContent = 'Copied!'
      setTimeout(() => { button.textContent = 'Copy' }, 1500)
    } catch {
      // Clipboard may be unavailable; ignore silently
    }
  }

  if (html === null) return <p className="whitespace-pre-wrap">{text}</p>
  return <div onClick={handleClick} dangerouslySetInnerHTML={{ __html: html }} />
})
