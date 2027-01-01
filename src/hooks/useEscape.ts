import { useEffect, useRef } from 'react'

/**
 * Esc for a panel shown over the (still mounted) Overlay. It is taken before
 * the chat's own Esc, which would stop a reply the user can't see from here.
 * Holding the key counts once, and Esc that cancels an IME composition is left alone.
 */
export function useEscape(onEscape: () => void) {
  const handler = useRef(onEscape)
  useEffect(() => { handler.current = onEscape })

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.stopPropagation()
      if (!e.repeat) handler.current()
    }
    window.addEventListener('keydown', handleKey, true)
    return () => window.removeEventListener('keydown', handleKey, true)
  }, [])
}
