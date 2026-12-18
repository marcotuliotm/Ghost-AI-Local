import { act, renderHook } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { CONFIRM_TIMEOUT_MS, useConfirmClick } from '../hooks/useConfirmClick'

describe('useConfirmClick', () => {
  afterEach(() => { vi.useRealTimers() })

  it('should run the action only on the second click of the same button', () => {
    const action = vi.fn()
    const { result } = renderHook(() => useConfirmClick())
    act(() => { result.current.confirm('a', action) })
    expect(action).not.toHaveBeenCalled()
    expect(result.current.isArmed('a')).toBe(true)
    act(() => { result.current.confirm('a', action) })
    expect(action).toHaveBeenCalledTimes(1)
    expect(result.current.isArmed('a')).toBe(false)
  })

  it('should move the arming to another button instead of running anything', () => {
    const action = vi.fn()
    const { result } = renderHook(() => useConfirmClick())
    act(() => { result.current.confirm('a', action) })
    act(() => { result.current.confirm('b', action) })
    expect(action).not.toHaveBeenCalled()
    expect(result.current.isArmed('a')).toBe(false)
    expect(result.current.isArmed('b')).toBe(true)
  })

  it('should disarm on cancel and after the timeout', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useConfirmClick())
    act(() => { result.current.confirm('a', vi.fn()) })
    act(() => { result.current.cancel() })
    expect(result.current.isArmed('a')).toBe(false)

    act(() => { result.current.confirm('a', vi.fn()) })
    act(() => { vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS - 1) })
    expect(result.current.isArmed('a')).toBe(true)
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current.isArmed('a')).toBe(false)
  })
})
