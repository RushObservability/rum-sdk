import { pushEvent, getConfig } from './core'
import { recordClick } from './frustration'

const INTERACTIVE_SELECTORS = 'button, a, [role="button"], input[type="submit"], input[type="button"]'

// Rage click: >3 clicks on the SAME element within this sliding window.
const RAGE_WINDOW_MS = 1_000
const RAGE_THRESHOLD = 3
// Dead click: a click on an interactive element that causes no page change
// within this window (no DOM mutation, URL change, scroll or app request).
const DEAD_WINDOW_MS = 3_000

let bound = false
let clickListener: ((event: MouseEvent) => void) | null = null

// Rage-click sliding window per element.
let rageTarget: Element | null = null
let rageTimes: number[] = []

// Active dead-click watchers we may need to clean up on destroy().
interface DeadWatcher {
  observer: MutationObserver
  net?: PerformanceObserver
  timer: ReturnType<typeof setTimeout>
  onScroll: () => void
}
let deadWatchers: DeadWatcher[] = []

/** Build the same target descriptor used for click interaction events. */
function describeTarget(el: Element): string {
  const tag = el.tagName.toLowerCase()
  const id = el.id ? `#${el.id}` : ''
  const classes = el.className
    ? `.${Array.from(el.classList).slice(0, 3).join('.')}`
    : ''
  // Element text can carry PII (names, amounts) — omit it when masked.
  const text = getConfig()?.maskInteractionText
    ? ''
    : (el.textContent ?? '').trim().slice(0, 100)
  return `${tag}${id}${classes}${text ? ` "${text}"` : ''}`
}

/** CSS path of up to 5 levels, stopping at an id, with :nth-of-type where needed. */
export function cssPath(el: Element): string {
  const parts: string[] = []
  for (let e: Element | null = el; e && e !== document.documentElement && parts.length < 5; e = e.parentElement) {
    const tag = e.tagName.toLowerCase()
    if (e.id) {
      parts.unshift(`${tag}#${e.id}`)
      break
    }
    const siblings = e.parentElement ? Array.from(e.parentElement.children).filter((c) => c.tagName === e!.tagName) : []
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(e) + 1})` : tag)
  }
  return parts.join(' > ')
}

/** Click position for heatmaps; y is viewport-relative inside position:fixed elements. */
function clickAttributes(event: MouseEvent, el: Element) {
  let fixed = false
  for (let e: Element | null = el; e && !fixed; e = e.parentElement) fixed = getComputedStyle(e).position === 'fixed'
  const vw = window.innerWidth
  return {
    selector: cssPath(el),
    x_pct: vw ? Math.round((event.clientX / vw) * 10_000) / 10_000 : 0,
    y_px: Math.round(fixed ? event.clientY : event.pageY),
    vw,
    fixed,
  }
}

/** Detect a rage click; emits one frustration event when the threshold trips. */
function detectRageClick(el: Element, target: string): void {
  const now = Date.now()
  if (rageTarget !== el) {
    rageTarget = el
    rageTimes = []
  }
  rageTimes.push(now)
  // Keep only clicks within the sliding window.
  rageTimes = rageTimes.filter((t) => now - t <= RAGE_WINDOW_MS)
  if (rageTimes.length > RAGE_THRESHOLD) {
    pushEvent({
      event_type: 'frustration',
      interaction_type: 'rage_click',
      interaction_target: target,
    })
    // Reset so we emit at most once per burst.
    rageTimes = []
    rageTarget = null
  }
}

/** The SDK's own ingest, replay and config requests are not a reaction to a click. */
function isSdkUrl(url: string): boolean {
  const cfg = getConfig()
  if (!cfg) return false
  const abs = (u: string) => new URL(u, location.href).href.split('?')[0]
  const path = abs(url)
  const ingest = abs(cfg.endpoint)
  const replay = abs(cfg.replayEndpoint ?? cfg.endpoint.replace(/\/rum\/ingest$/, '/rum/replay/ingest'))
  return path === ingest || path === replay || path.startsWith(`${new URL(ingest).origin}/api/v1/rum/config/`)
}

/**
 * Detect a dead click: watch for ANY DOM mutation, URL change, scroll or app request within
 * a short window after the click. If none happens, the click did nothing →
 * emit a dead_click frustration event. Conservative on purpose to avoid false
 * positives. The MutationObserver is one-shot and always disconnected.
 */
function detectDeadClick(target: string): void {
  let changed = false
  const startUrl = location.href

  const observer = new MutationObserver(() => {
    changed = true
  })
  try {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
  } catch {
    return
  }

  const onScroll = () => {
    changed = true
  }
  window.addEventListener('scroll', onScroll, { passive: true, capture: true })

  // A click that only fires a request (e.g. a silent save) did something.
  let net: PerformanceObserver | undefined
  try {
    net = new PerformanceObserver((list) => {
      if (list.getEntries().some((e) => !isSdkUrl(e.name))) changed = true
    })
    net.observe({ type: 'resource' })
  } catch { /* unsupported → DOM, URL and scroll only */ }

  const timer = setTimeout(() => {
    cleanup()
    const navigated = location.href !== startUrl
    if (!changed && !navigated) {
      pushEvent({
        event_type: 'frustration',
        interaction_type: 'dead_click',
        interaction_target: target,
      })
    }
  }, DEAD_WINDOW_MS)

  const watcher: DeadWatcher = { observer, net, timer, onScroll }
  deadWatchers.push(watcher)

  function cleanup(): void {
    observer.disconnect()
    net?.disconnect()
    clearTimeout(timer)
    window.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions)
    deadWatchers = deadWatchers.filter((w) => w !== watcher)
  }
}

export function initInteractions(): void {
  if (bound) return // single global click listener
  bound = true

  clickListener = (event: MouseEvent): void => {
    const target = event.target as Element | null
    if (!target?.closest || target.closest('[data-rush-no-capture]')) return
    const cfg = getConfig()

    if (cfg?.trackHeatmaps) {
      const attrs = clickAttributes(event, target)
      pushEvent({
        event_type: 'heatmap',
        interaction_type: 'click',
        interaction_target: attrs.selector,
        attributes: JSON.stringify(attrs),
      })
    }

    const interactive = target.closest(INTERACTIVE_SELECTORS)
    if (!interactive || !cfg?.trackInteractions) return

    const descriptor = describeTarget(interactive)

    // Record for the error-click signal (errors.ts reads this).
    recordClick(descriptor)

    pushEvent({
      event_type: 'interaction',
      interaction_type: 'click',
      interaction_target: descriptor,
      attributes: JSON.stringify(clickAttributes(event, interactive)),
    })

    detectRageClick(interactive, descriptor)
    detectDeadClick(descriptor)
  }

  document.addEventListener('click', clickListener, { capture: true, passive: true })
}

/** Detach the click listener and tear down any in-flight dead-click watchers. */
export function destroyInteractions(): void {
  if (clickListener) {
    document.removeEventListener('click', clickListener, { capture: true } as EventListenerOptions)
    clickListener = null
  }
  for (const w of deadWatchers) {
    w.observer.disconnect()
    w.net?.disconnect()
    clearTimeout(w.timer)
    window.removeEventListener('scroll', w.onScroll, { capture: true } as EventListenerOptions)
  }
  deadWatchers = []
  rageTarget = null
  rageTimes = []
  bound = false
}
