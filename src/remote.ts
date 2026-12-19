import type { RushRUMConfig } from './types'
import { withKey } from './core'
import { internalFetch } from './network'
import { getSessionId, sessionGet, sessionSet, setMemoryPersistence } from './session'

const CACHE_KEY = 'rush_rum_rcfg'
const TIMEOUT_MS = 1_500
// Server field → local option. null/missing server values keep the local one.
const FIELDS: Array<[string, keyof RushRUMConfig]> = [
  ['sample_rate', 'sampleRate'],
  ['replay_enabled', 'trackSessionReplay'],
  ['replay_sample_rate', 'replaySampleRate'],
  ['replay_mode', 'replayMode'],
  ['replay_privacy', 'replayPrivacy'],
]

/**
 * Local config with `GET {origin}/api/v1/rum/config/{app}` overrides applied,
 * fetched once per session (cached in session storage, 1.5 s timeout, failures
 * ignored). Resolves null when the server sets enabled: false.
 */
export async function withRemoteConfig(cfg: RushRUMConfig): Promise<RushRUMConfig | null> {
  setMemoryPersistence(cfg.persistence === 'memory')
  getSessionId() // a new session drops the previous session's cached config
  let raw = sessionGet(CACHE_KEY)
  if (!raw) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      const url = `${new URL(cfg.endpoint, location.href).origin}/api/v1/rum/config/${encodeURIComponent(cfg.app.name)}`
      const res = await internalFetch(withKey(url, cfg.apiKey), { signal: ctrl.signal })
      if (res.ok) sessionSet(CACHE_KEY, (raw = await res.text()))
    } catch { /* timeout, network error, old backend: keep local config */ }
    clearTimeout(timer)
  }
  let remote: Record<string, unknown> = {}
  try {
    remote = JSON.parse(raw ?? '{}') ?? {}
  } catch { /* not JSON: keep local config */ }
  if (remote.enabled === false) return null
  const merged: Record<string, unknown> = { ...cfg }
  for (const [from, to] of FIELDS) if (remote[from] != null) merged[to] = remote[from]
  return merged as unknown as RushRUMConfig
}
