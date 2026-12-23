import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

// Rounding slack: scrollTop can be fractional
const AT_END_PX = 1
// Scrolling down to this close to the end follows again
const BOTTOM_THRESHOLD_PX = 16

/**
 * Keeps a scroll area at its end while new content arrives, until the user
 * scrolls up to read something earlier. Scrolling back to the end, or
 * `scrollToBottom`, follows again.
 *
 * `version` changes with the content (the messages array). Content that grows
 * later, such as a reply whose HTML comes back from Rust after the render, is
 * caught by a ResizeObserver on `contentRef`.
 */
export function useStickToBottom(version: unknown) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(true)
  const lastTopRef = useRef(0)
  const [following, setFollowing] = useState(true)

  const setFollow = useCallback((follow: boolean) => {
    followingRef.current = follow
    setFollowing(follow)
  }, [])

  const followEnd = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // Nothing to scroll (the chat was cleared): the next reply is followed
    if (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight && !followingRef.current) setFollow(true)
    if (!followingRef.current) return
    el.scrollTop = el.scrollHeight
    lastTopRef.current = el.scrollTop
  }, [setFollow])

  const scrollToBottom = useCallback(() => {
    setFollow(true)
    followEnd()
  }, [setFollow, followEnd])

  // Only moving up stops following: content that grew since the last scroll
  // also leaves the end out of view, but the position doesn't go back.
  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el || el.clientHeight === 0) return // hidden (another view is open)
    const movedUp = el.scrollTop < lastTopRef.current
    lastTopRef.current = el.scrollTop
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    // A slow trackpad scroll goes up a few pixels at a time: any move up that
    // leaves the end counts, or the next chunk of text would undo it.
    if (movedUp && distance > AT_END_PX) setFollow(false)
    else if (distance < BOTTOM_THRESHOLD_PX) setFollow(true)
  }, [setFollow])

  useLayoutEffect(followEnd, [version, followEnd])

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(followEnd)
    if (scrollRef.current) observer.observe(scrollRef.current)
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [followEnd])

  return { scrollRef, contentRef, following, scrollToBottom, onScroll }
}
