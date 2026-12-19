import { pushEvent, flush, flushBeacon, getConfig, setPage } from './core'
import { generateId } from './session'

let patched = false
let viewId = ''
let viewKey = ''
let visibleMs = 0
let visibleSince: number | null = null
let maxScroll = 0
// The hard page view waits for `load` so its duration is the real load time.
let pendingHard: (() => void) | null = null

const now = () => performance.now()

export function initPageViews(): void {
  startView(true)

  if (patched) return // don't re-wrap history on a repeat init
  patched = true

  // SPA navigation: history.pushState / replaceState
  const origPush = history.pushState.bind(history)
  const origReplace = history.replaceState.bind(history)

  history.pushState = function (...args: Parameters<typeof origPush>) {
    origPush(...args)
    navigate()
  }

  history.replaceState = function (...args: Parameters<typeof origReplace>) {
    origReplace(...args)
    navigate()
  }

  // Back/forward navigation
  window.addEventListener('popstate', navigate)
  window.addEventListener('scroll', trackScroll, { passive: true })
  document.addEventListener('visibilitychange', trackVisibility)
  window.addEventListener('pagehide', () => {
    leaveView()
    flushBeacon()
  })
}

/** Path (plus query when captureQueryParams) — what makes a new page view. */
function routeKey(): string {
  return location.pathname + (getConfig()?.captureQueryParams ? location.search : '')
}

function trackScroll(): void {
  const height = document.documentElement.scrollHeight
  const pct = height > 0 ? Math.round(((window.scrollY + window.innerHeight) / height) * 100) : 100
  maxScroll = Math.max(maxScroll, Math.min(100, pct))
}

function trackVisibility(): void {
  if (document.visibilityState === 'hidden') {
    if (visibleSince !== null) visibleMs += now() - visibleSince
    visibleSince = null
  } else if (visibleSince === null) {
    visibleSince = now()
  }
}

function firePendingHard(): void {
  const emit = pendingHard
  pendingHard = null
  emit?.()
}

function startView(hard: boolean): void {
  viewId = generateId()
  viewKey = routeKey()
  setPage()
  visibleMs = 0
  visibleSince = document.visibilityState === 'hidden' ? null : now()
  maxScroll = 0
  const id = viewId
  const emit = () =>
    pushEvent({
      event_type: 'pageview',
      event_name: document.title,
      duration_ms: hard ? loadTime() : 0,
      attributes: JSON.stringify({ pageview_id: id, navigation_type: hard ? 'hard' : 'soft' }),
    })
  if (hard && !((navigationEntry()?.loadEventEnd ?? 0) > 0)) {
    pendingHard = emit
    // Inside a load handler loadEventEnd is still 0, so wait one more task.
    if (document.readyState === 'complete') setTimeout(firePendingHard, 0)
    else window.addEventListener('load', () => setTimeout(firePendingHard, 0), { once: true })
  } else {
    emit()
  }
}

function leaveView(): void {
  firePendingHard()
  trackScroll()
  const duration = visibleMs + (visibleSince !== null ? now() - visibleSince : 0)
  pushEvent({
    event_type: 'pageleave',
    event_name: document.title,
    duration_ms: Math.round(duration),
    attributes: JSON.stringify({ pageview_id: viewId, max_scroll_pct: maxScroll }),
  })
}

function navigate(): void {
  if (routeKey() === viewKey) return // replaceState/pushState without a route change
  leaveView()
  // Send queued events with the old page before meta moves to the new one.
  flush()
  startView(false)
}

function navigationEntry(): PerformanceNavigationTiming | undefined {
  if (typeof performance === 'undefined' || !performance.getEntriesByType) return undefined
  return (performance.getEntriesByType('navigation') as PerformanceNavigationTiming[])[0]
}

function loadTime(): number {
  const nav = navigationEntry()
  return nav ? Math.max(0, nav.loadEventEnd - nav.startTime) : 0
}
