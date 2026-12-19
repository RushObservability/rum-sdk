import type { RumEvent, RumMeta, RumPayload, RushRUMConfig } from './types'
import {
  getSessionId,
  isSessionSampled,
  getUtm,
  getAnonymousId,
  clearAnonymousId,
  setMemoryPersistence,
} from './session'
import { detectBrowser } from './browser'
import { sendBatch, drainBuffer } from './transport'
import { internalXHR } from './network'

/** Keep in step with package.json (a unit test checks it). */
export const SDK_VERSION = '0.4.0'
const OPT_OUT_KEY = 'rush_rum_optout'

const MAX_BATCH = 30
const FLUSH_INTERVAL_MS = 250
// Cap the in-memory queue so a flush outage (offline / failing backend) can't
// grow it without bound; drop oldest on overflow.
const MAX_QUEUE = 1000

let config: RushRUMConfig | null = null
let queue: RumEvent[] = []
let flushTimer: ReturnType<typeof setInterval> | null = null
let browserInfo: ReturnType<typeof detectBrowser> | null = null
let sampledIn = true
let initialized = false
// Consent: undefined until decided (configure / optOut / optIn).
let optedOut: boolean | undefined
let anonymousId = ''
// Page fields for meta, pinned per view by the pageview tracker so events queued
// before a navigation are sent with the page they happened on. null = live.
let page: { url: string; path: string } | null = null
// Called after an `error` event is queued (replay's on-error trigger).
let errorHook: (() => void) | null = null

// Dynamic user override (set via RushRUM.setUser) — takes precedence over the
// config.user callback when set. undefined = not overridden; null = cleared.
let userOverride: { id?: string } | null | undefined = undefined
// Global attributes merged into every event's `attributes` JSON.
let globalAttributes: Record<string, unknown> = {}

// Listener refs kept so destroy() can detach them.
let onVisibility: (() => void) | null = null
let onPageHide: (() => void) | null = null
let onOnline: (() => void) | null = null

export function configure(cfg: RushRUMConfig): void {
  // Idempotent: a second init() is a no-op, so we never start duplicate timers,
  // handlers, or (via the trackers) double-wrap fetch/XHR/history.
  if (initialized) return
  config = cfg
  setMemoryPersistence(cfg.persistence === 'memory')
  browserInfo = detectBrowser()
  optedOut = hasOptedOut(cfg)
  // Mint the session now so its UTM params come from the landing URL.
  getSessionId()
  // Sampling is decided ONCE per session and applied to every event.
  sampledIn = isSessionSampled(cfg.sampleRate ?? 1)
  initialized = true
  startFlushTimer()
  setupBeaconFlush()
  setupOnlineDrain()
  // Drain anything buffered offline on a previous load (oldest first).
  if (canSend() && persistent()) void drainBuffer()
}

function persistent(): boolean {
  return config?.persistence !== 'memory'
}

function canSend(): boolean {
  return !!config && sampledIn && !optedOut
}

export function isSampledIn(): boolean {
  return sampledIn
}

/** Append `?api_key=` (or `&api_key=`) when a key is configured. */
export function withKey(url: string, key = config?.apiKey): string {
  return key ? `${url}${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}` : url
}

/**
 * Opted out when the user chose so (optOut(), persisted in localStorage unless
 * persistence is 'memory'), else by optOutByDefault, else by DNT/GPC when
 * respectDoNotTrack is set. An explicit optIn() beats the defaults.
 */
export function hasOptedOut(cfg: RushRUMConfig | null = config): boolean {
  if (optedOut !== undefined) return optedOut
  let stored: string | null = null
  try {
    stored = localStorage.getItem(OPT_OUT_KEY)
  } catch { /* blocked */ }
  if (stored) return stored === '1'
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
  return !!(cfg?.optOutByDefault || (cfg?.respectDoNotTrack && (nav.doNotTrack === '1' || nav.globalPrivacyControl === true)))
}

function rememberChoice(out: boolean): void {
  optedOut = out
  if (!persistent()) return
  try {
    localStorage.setItem(OPT_OUT_KEY, out ? '1' : '0')
  } catch { /* best-effort */ }
}

/** Stop capturing and sending; drop queued events and the anonymous id. */
export function optOut(): void {
  rememberChoice(true)
  queue = []
  anonymousId = ''
  clearAnonymousId()
}

export function optIn(): void {
  rememberChoice(false)
}

/** Set/override the current user id; reflected in meta.user_id. null clears it. */
export function setUserOverride(user: { id?: string } | null): void {
  userOverride = user
}

/** Pin meta page fields to the current location (call after flushing the old view). */
export function setPage(): void {
  page = { url: sanitizeUrl(location.href), path: location.pathname }
}

export function setErrorHook(hook: (() => void) | null): void {
  errorHook = hook
}

export function setGlobalAttrs(attrs: Record<string, unknown>): void {
  globalAttributes = { ...globalAttributes, ...attrs }
}

export function clearGlobalAttrs(): void {
  globalAttributes = {}
}

/**
 * Merge global attributes into an event's `attributes` JSON. Event-specific keys
 * win over globals. No-op when there are no globals. Parse failures fall back to
 * keeping the event's original attributes untouched.
 */
function applyGlobalAttributes(event: RumEvent): void {
  const keys = Object.keys(globalAttributes)
  if (keys.length === 0) return
  let existing: Record<string, unknown> = {}
  if (event.attributes) {
    try {
      const parsed = JSON.parse(event.attributes)
      if (parsed && typeof parsed === 'object') existing = parsed as Record<string, unknown>
    } catch {
      return // unparseable existing attributes — leave them as-is
    }
  }
  event.attributes = JSON.stringify({ ...globalAttributes, ...existing })
}

export function getConfig(): RushRUMConfig | null {
  return config
}

export function isInitialized(): boolean {
  return initialized
}

/** Strip query string + hash from a URL unless the caller opted in via config. */
export function sanitizeUrl(url: string): string {
  if (config?.captureQueryParams) return url
  let end = url.length
  const q = url.indexOf('?')
  const h = url.indexOf('#')
  if (q !== -1) end = Math.min(end, q)
  if (h !== -1) end = Math.min(end, h)
  return url.slice(0, end)
}

/**
 * High-resolution wall-clock time in nanoseconds (backend stores i64 ns).
 * timeOrigin + now() captures sub-millisecond ordering; the float quantizes at
 * ~256ns at this magnitude, which is far finer than RUM needs.
 */
function nowNs(): number {
  const ms =
    typeof performance !== 'undefined' && performance.timeOrigin
      ? performance.timeOrigin + performance.now()
      : Date.now()
  return Math.round(ms * 1_000_000)
}

export function pushEvent(event: RumEvent): void {
  if (!config || !sampledIn || optedOut) return
  event.timestamp = event.timestamp ?? nowNs()

  // beforeSend may mutate or drop the event. A throwing hook must never break
  // collection, so swallow errors and keep the (un-hooked) event.
  if (config.beforeSend) {
    try {
      const result = config.beforeSend(event)
      if (result === null) return // explicitly dropped
      event = result ?? event
    } catch {
      /* ignore a misbehaving beforeSend */
    }
  }

  // Merge global attributes (event-specific keys win) into the stringified JSON.
  // identify carries user traits only.
  if (event.event_type !== 'identify') applyGlobalAttributes(event)

  queue.push(event)
  // Cap the queue: drop oldest first so the newest signal survives a backlog.
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
  if (event.event_type === 'error') errorHook?.()
  if (queue.length >= MAX_BATCH) flush()
}

function buildMeta(): RumMeta {
  const cfg = config!
  const bi = browserInfo!
  let userId = ''
  // setUser() override (when set) wins over the config.user callback.
  if (userOverride !== undefined) {
    userId = userOverride?.id ?? ''
  } else {
    try {
      const u = cfg.user?.()
      userId = u?.id ?? ''
    } catch {
      /* ignore */
    }
  }

  if (!anonymousId && persistent() && !optedOut) anonymousId = getAnonymousId()
  let timezone = ''
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch { /* no Intl */ }

  return {
    app_name: cfg.app.name,
    app_version: cfg.app.version ?? '',
    environment: cfg.environment ?? '',
    session_id: getSessionId(),
    user_id: userId,
    page_url: page?.url ?? sanitizeUrl(location.href),
    page_path: page?.path ?? location.pathname,
    view_name: document.title,
    referrer: sanitizeUrl(document.referrer),
    browser_name: bi.browserName,
    browser_version: bi.browserVersion,
    os_name: bi.osName,
    os_version: bi.osVersion,
    device_type: bi.deviceType,
    screen_width: bi.screenWidth,
    screen_height: bi.screenHeight,
    anonymous_id: persistent() && !optedOut ? anonymousId : '',
    ...(getUtm() as Pick<RumMeta, 'utm_source' | 'utm_medium' | 'utm_campaign' | 'utm_term' | 'utm_content'>),
    timezone,
    language: navigator.language ?? '',
    viewport_width: window.innerWidth,
    viewport_height: window.innerHeight,
    sdk_version: SDK_VERSION,
  }
}

export function flush(): void {
  if (!config || queue.length === 0) return
  const endpoint = withKey(config.endpoint)
  const compress = config.compress === true
  // Drain in batches so a burst doesn't leave a remainder waiting for the timer.
  while (queue.length > 0) {
    const events = queue.splice(0, MAX_BATCH)
    const payload: RumPayload = { meta: buildMeta(), events }
    const body = JSON.stringify(payload)
    // Transport handles retry/backoff + offline buffering; fire-and-forget.
    void sendBatch(endpoint, body, compress, true, persistent())
  }
}

/** Send the queue now via sendBeacon (unload path: no retry, no compression). */
export function flushBeacon(): void {
  if (!config || queue.length === 0) return
  const url = withKey(config.endpoint)
  const body = JSON.stringify({ meta: buildMeta(), events: queue.splice(0) } satisfies RumPayload)
  if (navigator.sendBeacon) {
    navigator.sendBeacon(url, body)
  } else {
    // Sync XHR as last resort (not recommended but works for unload).
    try {
      const xhr = internalXHR()
      xhr.open('POST', url, false)
      xhr.setRequestHeader('Content-Type', 'application/json')
      xhr.send(body)
    } catch {
      /* ignore */
    }
  }
}

function startFlushTimer(): void {
  if (flushTimer) return
  flushTimer = setInterval(() => {
    if (queue.length > 0) flush()
  }, FLUSH_INTERVAL_MS)
}

function setupBeaconFlush(): void {
  if (typeof document === 'undefined') return
  onVisibility = () => {
    if (document.visibilityState === 'hidden') flushBeacon()
  }
  onPageHide = flushBeacon
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', onPageHide)
}

/** Drain the offline buffer whenever connectivity is restored. */
function setupOnlineDrain(): void {
  if (typeof window === 'undefined') return
  onOnline = () => {
    if (canSend() && persistent()) void drainBuffer()
  }
  window.addEventListener('online', onOnline)
}

/**
 * Stop collecting: flush the queue, clear the timer, and detach the unload
 * handlers. The fetch/XHR/history/click patches installed by the trackers stay
 * in place but become inert (pushEvent no-ops once config is null), so calling
 * init() again later is safe. Mainly for tests and SPA hot-reload.
 */
export function destroy(): void {
  flush()
  if (flushTimer) {
    clearInterval(flushTimer)
    flushTimer = null
  }
  if (typeof document !== 'undefined' && onVisibility) {
    document.removeEventListener('visibilitychange', onVisibility)
  }
  if (typeof window !== 'undefined' && onPageHide) {
    window.removeEventListener('pagehide', onPageHide)
  }
  if (typeof window !== 'undefined' && onOnline) {
    window.removeEventListener('online', onOnline)
  }
  onVisibility = null
  onPageHide = null
  onOnline = null
  queue = []
  config = null
  initialized = false
  userOverride = undefined
  globalAttributes = {}
  optedOut = undefined
  anonymousId = ''
  page = null
  errorHook = null
}
