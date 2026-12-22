import { useState, useEffect, useCallback } from 'react'
import type { LlamaCppDownloadProgress } from '../types'
import type { LlamaCppInstalledModel } from '../lib/llamacpp'

/**
 * Built-in engine (llama.cpp) models: what is downloaded, downloads in
 * progress, and the actions on them. `onChange` runs after a download or a
 * delete, so the caller can refresh the model list.
 */
export function useLlamaCpp(onChange?: () => void) {
  const [installed, setInstalled] = useState<LlamaCppInstalledModel[]>([])
  const [downloads, setDownloads] = useState<Record<string, LlamaCppDownloadProgress>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  // Whether the engine reads images (Tauri version, with each model's vision projector)
  const [imageSupport, setImageSupport] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const res = await window.ghostAPI.llamaCppList()
      setInstalled(res?.installed ?? [])
      setImageSupport(res?.imageSupport === true)
      // Downloads started before this view opened (e.g. from onboarding)
      setDownloads(prev => {
        const next = { ...prev }
        for (const d of res?.downloads ?? []) next[d.id] = d
        return next
      })
    } catch (err) {
      console.error('Failed to list built-in models:', err)
    }
  }, [])

  useEffect(() => {
    refresh()
    return window.ghostAPI.onLlamaCppProgress(p => {
      setDownloads(prev => ({ ...prev, [p.id]: p }))
    })
  }, [refresh])

  const download = useCallback(async (id: string) => {
    setErrors(prev => {
      const { [id]: _, ...rest } = prev
      return rest
    })
    setDownloads(prev => ({ ...prev, [id]: prev[id] ?? { id, downloaded: 0, total: 0 } }))
    try {
      const res = await window.ghostAPI.llamaCppDownload(id)
      if (!res.success && !res.canceled) setErrors(prev => ({ ...prev, [id]: res.error || 'Download failed' }))
    } catch (err: any) {
      setErrors(prev => ({ ...prev, [id]: err?.message || 'Download failed' }))
    } finally {
      setDownloads(prev => {
        const { [id]: _, ...rest } = prev
        return rest
      })
      await refresh()
      onChange?.()
    }
  }, [refresh, onChange])

  const cancel = useCallback((id: string) => {
    window.ghostAPI.llamaCppCancel(id)
  }, [])

  const remove = useCallback(async (fileName: string) => {
    // A failed delete used to show nothing (console only): keep it next to the model, by file name
    const fail = (error?: string) =>
      setErrors(prev => ({ ...prev, [fileName]: `Couldn't delete: ${error || 'unknown error'}` }))
    setErrors(prev => {
      const { [fileName]: _, ...rest } = prev
      return rest
    })
    try {
      const res = await window.ghostAPI.llamaCppDelete(fileName)
      if (!res.success) fail(res.error)
    } catch (err: any) {
      fail(err?.message)
    }
    await refresh()
    onChange?.()
  }, [refresh, onChange])

  return { installed, downloads, errors, imageSupport, download, cancel, remove, refresh }
}
