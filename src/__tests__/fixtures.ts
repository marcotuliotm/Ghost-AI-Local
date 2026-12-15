import { DEFAULT_SETTINGS } from '../hooks/useGhostAI'
import { DEFAULT_PRESET_ID, defaultPresets, updatePreset } from '../lib/presets'
import { vi } from 'vitest'
import type { NativeAudioAPI, NativeAudioEvent, Settings } from '../types'

// Settings for tests, built from the real defaults. `systemPrompt` and
// `suggestReplyPrompt` are applied to the General (default active) preset.
export function makeSettings(
  overrides: Partial<Settings> & { systemPrompt?: string; suggestReplyPrompt?: string } = {},
): Settings {
  const { systemPrompt, suggestReplyPrompt, ...rest } = overrides
  let presets = rest.presets ?? defaultPresets()
  if (systemPrompt !== undefined) presets = updatePreset(presets, DEFAULT_PRESET_ID, { systemPrompt })
  if (suggestReplyPrompt !== undefined) presets = updatePreset(presets, DEFAULT_PRESET_ID, { suggestReplyPrompt })
  return { ...DEFAULT_SETTINGS, ...rest, presets }
}

// The native audio mock from setup.ts: `emit` plays an event from Rust
export function nativeAudio() {
  return window.ghostAPI.nativeAudio as NativeAudioAPI & { emit: (e: NativeAudioEvent) => void } & {
    [K in keyof NativeAudioAPI]: ReturnType<typeof vi.fn>
  }
}

// A phrase as Rust sends it (transcribed, labeled, echo-checked)
export function segment(
  channel: 'mic' | 'system',
  text: string,
  extra: { speaker?: string; question?: boolean; retract?: string } = {},
): NativeAudioEvent {
  return { type: 'segment', channel, text, language: 'en', audio_ms: 2000, transcribe_ms: 300, queued: 0, ended_at: Date.now(), ...extra }
}
