import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent, RushRUMConfig } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')

async function start(overrides: Partial<RushRUMConfig> = {}) {
  vi.resetModules()
  core = await import('../src/core')
  const { initPageViews } = await import('../src/pageview')
  core.configure({
    endpoint: '/rum/ingest',
    app: { name: 'pv' },
    beforeSend: (e) => {
      events.push(e)
      return e
    },
    ...overrides,
  })
  initPageViews()
}

const attrs = (e: RumEvent) => JSON.parse(e.attributes ?? '{}')
const metas = () => vi.mocked(fetch).mock.calls.map((c) => JSON.parse(c[1]!.body as string))

beforeEach(() => {
  events = []
  sessionStorage.clear()
  history.replaceState(null, '', '/home')
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    { loadEventEnd: 1234.5, startTime: 0 } as PerformanceNavigationTiming,
  ])
})

afterEach(() => {
  core.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('page views', () => {
  it('sends the hard view with its load time, a pageview id and no trace ids', async () => {
    await start()
    const [view] = events
    expect(view.event_type).toBe('pageview')
    expect(view.duration_ms).toBe(1234.5)
    expect(view.trace_id).toBeUndefined()
    expect(view.span_id).toBeUndefined()
    expect(attrs(view)).toEqual({ pageview_id: expect.stringMatching(/^[0-9a-f-]{36}$/), navigation_type: 'hard' })
  })

  it('waits for load when the load time is not known yet', async () => {
    vi.useFakeTimers()
    vi.mocked(performance.getEntriesByType).mockReturnValue([])
    await start()
    expect(events).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(10)
    expect(events.map((e) => e.event_type)).toEqual(['pageview'])
  })

  it('counts pushState/replaceState only when the path changes', async () => {
    await start()
    history.replaceState({ scroll: 1 }, '')
    history.pushState(null, '', '/home?tab=2')
    history.replaceState(null, '', '/home#section')
    expect(events.filter((e) => e.event_type === 'pageview')).toHaveLength(1)
    history.pushState(null, '', '/settings')
    expect(events.map((e) => e.event_type)).toEqual(['pageview', 'pageleave', 'pageview'])
  })

  it('counts query changes when captureQueryParams is on', async () => {
    await start({ captureQueryParams: true })
    history.pushState(null, '', '/home?tab=2')
    expect(events.filter((e) => e.event_type === 'pageview')).toHaveLength(2)
  })

  it('leaves the old view, flushes with the old page meta, then starts a soft view', async () => {
    await start()
    const hardId = attrs(events[0]).pageview_id
    core.pushEvent({ event_type: 'custom', event_name: 'on-home' })
    history.pushState(null, '', '/settings')
    const [leave, soft] = events.slice(2)
    expect(leave.event_type).toBe('pageleave')
    expect(attrs(leave)).toEqual({ pageview_id: hardId, max_scroll_pct: expect.any(Number) })
    expect(leave.duration_ms).toBeGreaterThanOrEqual(0)
    expect(soft.duration_ms).toBe(0)
    expect(attrs(soft).navigation_type).toBe('soft')
    expect(attrs(soft).pageview_id).not.toBe(hardId)
    const [first] = metas()
    expect(first.meta.page_path).toBe('/home')
    expect(first.events.map((e: RumEvent) => e.event_type)).toEqual(['pageview', 'custom', 'pageleave'])
    core.flush()
    expect(metas()[1].meta.page_path).toBe('/settings')
  })

  it('tracks popstate as a navigation', async () => {
    await start()
    // Simulate back/forward: the browser has already moved location when popstate fires.
    const origReplace = Object.getPrototypeOf(history).replaceState
    origReplace.call(history, null, '', '/previous')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(events.map((e) => e.event_type)).toEqual(['pageview', 'pageleave', 'pageview'])
    expect(metas()[0].meta.page_path).toBe('/home')
  })

  it('reports max scroll and sends a pageleave by beacon on pagehide', async () => {
    const beacon = vi.fn(() => true)
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true })
    Object.defineProperty(document.documentElement, 'scrollHeight', { value: 4000, configurable: true })
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1000)
    await start()
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(1000)
    window.dispatchEvent(new Event('scroll'))
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(0)
    window.dispatchEvent(new Event('pagehide'))
    const leave = events.find((e) => e.event_type === 'pageleave')!
    expect(attrs(leave).max_scroll_pct).toBe(50)
    const sent = JSON.parse(beacon.mock.calls.at(-1)![1] as string)
    expect(sent.events.some((e: RumEvent) => e.event_type === 'pageleave')).toBe(true)
    delete (navigator as any).sendBeacon
    delete (document.documentElement as any).scrollHeight
  })
})
