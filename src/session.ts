const SESSION_KEY = 'rush_rum_sid'
const SESSION_TS_KEY = 'rush_rum_sts'
const SESSION_SAMPLED_KEY = 'rush_rum_smp'
const UTM_KEY = 'rush_rum_utm'
const ANON_KEY = 'rush_rum_aid'
const TIMEOUT_MS = 30 * 60 * 1000 // 30 minutes
// Per-session values (sampling decisions, replay start, remote config) that a
// new session must forget.
export const SESSION_SCOPED_KEYS = [SESSION_SAMPLED_KEY, 'rush_rum_rsmp', 'rush_rum_rst', 'rush_rum_rcfg']
const UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const mem: Record<string, string> = {}
const memStore: KV = {
  getItem: (k) => mem[k] ?? null,
  setItem: (k, v) => { mem[k] = v },
  removeItem: (k) => { delete mem[k] },
}
let memoryOnly = false

/** persistence: 'memory' keeps session state in this page only (no Web Storage). */
export function setMemoryPersistence(on: boolean): void {
  memoryOnly = on
}

/** sessionStorage, or an in-memory store in memory mode / when it is unavailable. */
function store(): KV {
  if (!memoryOnly) {
    try {
      sessionStorage.getItem(SESSION_KEY)
      return sessionStorage
    } catch { /* blocked storage → memory */ }
  }
  return memStore
}

export function sessionGet(key: string): string | null {
  try {
    return store().getItem(key)
  } catch {
    return null
  }
}

export function sessionSet(key: string, value: string): void {
  try {
    store().setItem(key, value)
  } catch { /* quota / blocked — best-effort */ }
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export function getSessionId(): string {
  const s = store()
  try {
    const stored = s.getItem(SESSION_KEY)
    const ts = s.getItem(SESSION_TS_KEY)
    const now = Date.now()

    if (stored && ts && now - Number(ts) < TIMEOUT_MS) {
      s.setItem(SESSION_TS_KEY, String(now))
      return stored
    }

    const id = generateId()
    s.setItem(SESSION_KEY, id)
    s.setItem(SESSION_TS_KEY, String(now))
    // New logical session → re-decide sampling etc. next time they're asked.
    for (const k of SESSION_SCOPED_KEYS) s.removeItem(k)
    // UTM params come from the session's landing URL and stick for the session.
    const q = new URLSearchParams(location.search)
    s.setItem(UTM_KEY, JSON.stringify(Object.fromEntries(UTM_PARAMS.map((p) => [p, q.get(p) ?? '']))))
    return id
  } catch {
    // Storage write failed (quota) → a per-call id is all we can offer.
    return generateId()
  }
}

/** The session's landing-page UTM params; every key present, '' when unset. */
export function getUtm(): Record<string, string> {
  let saved: Record<string, string> = {}
  try {
    saved = JSON.parse(sessionGet(UTM_KEY) || '{}')
  } catch { /* corrupt → empty */ }
  return Object.fromEntries(UTM_PARAMS.map((p) => [p, String(saved[p] ?? '')]))
}

/**
 * Decide whether THIS session is sampled — once per session, cached so every
 * event in the session shares the same decision. Returns true if it should be
 * recorded. Cleared whenever a new session id is minted (see getSessionId).
 */
export function isSessionSampled(sampleRate: number, key = SESSION_SAMPLED_KEY): boolean {
  if (sampleRate >= 1) return true
  if (sampleRate <= 0) return false
  // Ensure a session id exists first, so a fresh session clears any stale flag.
  getSessionId()
  const stored = sessionGet(key)
  if (stored !== null) return stored === '1'
  const sampled = Math.random() < sampleRate
  sessionSet(key, sampled ? '1' : '0')
  return sampled
}

export function touchSession(): void {
  sessionSet(SESSION_TS_KEY, String(Date.now()))
}

/** Persistent per-browser visitor id (localStorage). '' when storage is blocked. */
export function getAnonymousId(): string {
  try {
    let id = localStorage.getItem(ANON_KEY)
    if (!id) {
      id = generateId()
      localStorage.setItem(ANON_KEY, id)
    }
    return id
  } catch {
    return ''
  }
}

export function clearAnonymousId(): void {
  try {
    localStorage.removeItem(ANON_KEY)
  } catch { /* ignore */ }
}
