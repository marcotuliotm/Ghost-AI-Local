import { useCallback, useEffect, useRef, useState } from 'react'

/** How long a destructive button stays armed after the first click */
export const CONFIRM_TIMEOUT_MS = 4000

/**
 * Two-click confirmation for destructive buttons (delete, restore defaults):
 * the first click arms the button identified by `key`, a second click on the
 * same button runs the action. The button disarms on its own after
 * CONFIRM_TIMEOUT_MS, on `cancel()` (wire it to onBlur) and when another
 * button is armed — so a stray click never destroys anything.
 */
export function useConfirmClick(timeoutMs = CONFIRM_TIMEOUT_MS) {
  const [armed, setArmed] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clear = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }

  const cancel = useCallback(() => {
    clear()
    setArmed(null)
  }, [])

  const confirm = useCallback((key: string, action: () => void | Promise<void>) => {
    clear()
    if (armed !== key) {
      setArmed(key)
      timer.current = setTimeout(() => setArmed(null), timeoutMs)
      return
    }
    setArmed(null)
    return action()
  }, [armed, timeoutMs])

  useEffect(() => clear, [])

  return { isArmed: (key: string) => armed === key, confirm, cancel }
}
