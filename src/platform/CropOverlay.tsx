import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

interface Selection { x: number; y: number; width: number; height: number }

// Selections smaller than this (CSS px) are treated as a stray click
const MIN_SIZE = 5

export function normalizeSelection(x0: number, y0: number, x1: number, y1: number): Selection {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) }
}

/**
 * Crop overlay (Tauri): the window labeled "crop" covers the display under the
 * pointer and shows its capture dimmed. Drag to select a region (shown at full
 * brightness), release to send it, Esc to cancel. The crop itself is cut by
 * the Rust side from the native-resolution capture (crop_finish).
 */
export function CropOverlay() {
  const [image, setImage] = useState<string | null>(null)
  const [sel, setSel] = useState<Selection | null>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const done = useRef(false)

  const finish = (selection: Selection | null) => {
    if (done.current) return
    done.current = true
    void invoke('crop_finish', { selection, viewWidth: window.innerWidth, viewHeight: window.innerHeight })
  }

  useEffect(() => {
    invoke<string | null>('crop_preview').then(url => (url ? setImage(url) : finish(null)), () => finish(null))
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') finish(null) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const point = (e: React.MouseEvent) => ({ x: e.clientX, y: e.clientY })

  return (
    <div
      data-testid="crop-overlay"
      style={{ position: 'fixed', inset: 0, cursor: 'crosshair', background: '#000', overflow: 'hidden', userSelect: 'none' }}
      onMouseDown={e => { start.current = point(e); setSel(null) }}
      onMouseMove={e => {
        if (!start.current) return
        const p = point(e)
        setSel(normalizeSelection(start.current.x, start.current.y, p.x, p.y))
      }}
      onMouseUp={e => {
        if (!start.current) return
        const p = point(e)
        const s = normalizeSelection(start.current.x, start.current.y, p.x, p.y)
        start.current = null
        if (s.width > MIN_SIZE && s.height > MIN_SIZE) finish(s)
        else setSel(null)
      }}
    >
      {image && (
        <>
          <img src={image} alt="" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', filter: 'brightness(0.4)' }} />
          {sel && (
            <div style={{
              position: 'absolute', left: sel.x, top: sel.y, width: sel.width, height: sel.height,
              backgroundImage: `url(${image})`, backgroundSize: `${window.innerWidth}px ${window.innerHeight}px`,
              backgroundPosition: `${-sel.x}px ${-sel.y}px`, outline: '2px dashed #00ff88',
            }}>
              <span style={{
                position: 'absolute', right: 0, top: '100%', marginTop: 4, padding: '2px 6px', borderRadius: 4,
                background: 'rgba(0,0,0,0.7)', color: '#00ff88', font: '12px -apple-system, sans-serif',
              }}>
                {Math.round(sel.width)}x{Math.round(sel.height)}
              </span>
            </div>
          )}
        </>
      )}
      <div style={{
        position: 'absolute', top: 20, left: '50%', transform: 'translateX(-50%)', padding: '8px 16px', borderRadius: 8,
        background: 'rgba(0,0,0,0.7)', color: '#fff', font: '14px -apple-system, sans-serif', pointerEvents: 'none',
      }}>
        Click and drag to select region — Esc to cancel
      </div>
    </div>
  )
}
