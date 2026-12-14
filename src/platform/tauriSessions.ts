import { invoke } from '@tauri-apps/api/core'
import { isValidSessionId, sanitizeSession, searchSessions, type Session, type SessionSummary } from '../lib/sessions'

/**
 * Session history on Tauri: the same rules as electron/sessions.ts
 * (sanitized on save and load, UUID ids, sessions deleted this run aren't
 * saved again), with the encrypted files in Rust (src-tauri/src/vault.rs:
 * AES-256-GCM, key in the macOS Keychain). Without a key store nothing is saved.
 */
export class TauriSessionStore {
  private sessions = new Map<string, Session>()
  private loading: Promise<void> | null = null
  // Deleted this run: the UI may still hold that session open and save it
  // again on the next change; refusing lets it start a new one instead
  private deleted = new Set<string>()

  private load(): Promise<void> {
    this.loading ??= invoke<{ sessions: string[] }>('sessions_load').then(
      res => {
        for (const text of res.sessions ?? []) {
          try {
            const session = sanitizeSession(JSON.parse(text))
            if (session) this.sessions.set(session.id, session)
          } catch {
            // skip unreadable sessions
          }
        }
      },
      () => {},
    )
    return this.loading
  }

  async status(): Promise<{ encrypted: boolean }> {
    try {
      return await invoke<{ encrypted: boolean }>('sessions_status')
    } catch {
      return { encrypted: false }
    }
  }

  async save(raw: unknown): Promise<{ success: boolean; deleted?: boolean; error?: string }> {
    const session = sanitizeSession(raw)
    if (!session) return { success: false }
    if (this.deleted.has(session.id)) return { success: false, deleted: true }
    await this.load()
    const res = await invoke<{ success: boolean; error?: string }>('sessions_write', { id: session.id, data: JSON.stringify(session) })
    if (res.success) this.sessions.set(session.id, session)
    return res
  }

  async search(query: string): Promise<SessionSummary[]> {
    await this.load()
    return searchSessions([...this.sessions.values()], query)
  }

  async get(id: string): Promise<Session | null> {
    if (!isValidSessionId(id)) return null
    await this.load()
    return this.sessions.get(id) ?? null
  }

  async delete(id: string) {
    if (!isValidSessionId(id)) return
    await this.load()
    this.sessions.delete(id)
    this.deleted.add(id)
    await invoke('sessions_remove', { id })
  }

  // Sessions the Electron app saved that can be imported (no Keychain access yet)
  async legacyCount(): Promise<number> {
    try {
      return (await invoke<{ count: number }>('sessions_legacy_scan')).count
    } catch {
      return 0
    }
  }

  /**
   * Import the Electron app's sessions: Rust decrypts them (macOS asks once
   * for its Keychain item), and each goes through the same sanitizing as any
   * save. Sessions already here are kept as they are. Imported ids are
   * remembered, so deleting one here doesn't bring it back on the next import.
   */
  async importLegacy(): Promise<{ imported: number; failed: number; keyFound?: boolean; error?: string }> {
    await this.load()
    const res = await invoke<{ sessions: { id: string; data: string }[]; failed: number; keyFound?: boolean; error?: string }>('sessions_legacy_read')
    let imported = 0
    let failed = res.failed ?? 0
    let error = res.error
    const done: string[] = []
    for (const { id, data } of res.sessions ?? []) {
      let session: Session | null = null
      try {
        session = sanitizeSession(JSON.parse(data))
      } catch {
        // unreadable: counted as failed
      }
      if (!session || session.id !== id) {
        failed++
        continue
      }
      if (this.sessions.has(id)) {
        done.push(id)
        continue
      }
      const saved = await invoke<{ success: boolean; error?: string }>('sessions_write', { id, data: JSON.stringify(session) })
      if (!saved.success) {
        error = saved.error ?? 'Could not save the imported sessions'
        break
      }
      this.sessions.set(id, session)
      done.push(id)
      imported++
    }
    if (done.length > 0) await invoke('sessions_legacy_done', { ids: done })
    return { imported, failed, ...(res.keyFound === undefined ? {} : { keyFound: res.keyFound }), ...(error ? { error } : {}) }
  }

  async deleteAll() {
    await this.load()
    for (const id of this.sessions.keys()) this.deleted.add(id)
    this.sessions.clear()
    await invoke('sessions_remove_all')
  }
}
