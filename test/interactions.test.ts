import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent, RushRUMConfig } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')
let interactions: typeof import('../src/interactions')

async function start(overrides: Partial<RushRUMConfig> = {}) {
  vi.resetModules()
  core = await import('../src/core')
  interactions = await import('../src/interactions')
  core.configure({
    endpoint: '/rum/ingest',
    app: { name: 'clicks' },
    beforeSend: (e) => {
      events.push(e)
      return e
    },
    ...overrides,
  })
  interactions.initInteractions()
}

function click(el: Element, clientX = 300, clientY = 40) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY }))
}

const attrs = (e: RumEvent) => JSON.parse(e.attributes!)

beforeEach(() => {
  events = []
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1200)
  document.body.innerHTML = `
    <main><ul><li>a</li><li><button class="buy">Buy</button></li></ul></main>
    <nav id="top-nav" style="position: fixed"><a href="#x"><span>Home</span></a></nav>
    <section data-rush-no-capture><button>Secret</button></section>
    <p>plain text</p>`
})

afterEach(() => {
  interactions.destroyInteractions()
  core.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('click attributes', () => {
  it('adds selector, x_pct, y_px, vw and fixed to interaction events', async () => {
    await start({ trackInteractions: true })
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(500)
    const button = document.querySelector('button.buy')!
    const event = new MouseEvent('click', { bubbles: true, clientX: 300, clientY: 40 })
    Object.defineProperty(event, 'pageY', { value: 540 })
    button.dispatchEvent(event)
    const click = events.find((e) => e.event_type === 'interaction')!
    expect(attrs(click)).toEqual({
      selector: 'body > main > ul > li:nth-of-type(2) > button',
      x_pct: 0.25,
      y_px: 540,
      vw: 1200,
      fixed: false,
    })
  })

  it('uses clientY and stops the selector at an id inside a fixed element', async () => {
    await start({ trackInteractions: true })
    click(document.querySelector('#top-nav span')!, 1000, 12)
    expect(attrs(events[0])).toMatchObject({ selector: 'nav#top-nav > a', x_pct: 0.8333, y_px: 12, fixed: true })
  })

  it('skips elements inside data-rush-no-capture entirely', async () => {
    await start({ trackInteractions: true, trackHeatmaps: true })
    click(document.querySelector('section button')!)
    expect(events).toEqual([])
  })
})

describe('heatmaps', () => {
  it('emits a heatmap event for clicks on any element when trackHeatmaps is on', async () => {
    await start({ trackHeatmaps: true })
    click(document.querySelector('p')!)
    click(document.querySelector('button.buy')!)
    expect(events.map((e) => e.event_type)).toEqual(['heatmap', 'heatmap'])
    expect(events[0]).toMatchObject({ interaction_type: 'click', interaction_target: 'body > p' })
    expect(attrs(events[0])).toMatchObject({ selector: 'body > p', x_pct: 0.25, vw: 1200, fixed: false })
  })

  it('stays off by default', async () => {
    await start({ trackInteractions: true })
    click(document.querySelector('p')!)
    expect(events).toEqual([])
  })
})

describe('dead clicks', () => {
  let emitResource: (name: string) => void
  const dead = () => events.filter((e) => e.interaction_type === 'dead_click')

  beforeEach(() => {
    vi.useFakeTimers()
    emitResource = () => {}
    vi.stubGlobal('PerformanceObserver', class {
      constructor(private cb: (list: { getEntries: () => { name: string }[] }) => void) {}
      observe() {
        emitResource = (name) => this.cb({ getEntries: () => [{ name }] })
      }
      disconnect() {}
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('flags a click on a button when nothing happens', async () => {
    await start({ trackInteractions: true })
    click(document.querySelector('button.buy')!)
    await vi.advanceTimersByTimeAsync(3_100)
    expect(dead()).toHaveLength(1)
  })

  it('does not flag a click that starts an app request', async () => {
    await start({ trackInteractions: true })
    click(document.querySelector('button.buy')!)
    emitResource(`${location.origin}/api/cart?add=1`)
    await vi.advanceTimersByTimeAsync(3_100)
    expect(dead()).toEqual([])
  })

  it("ignores the SDK's own uploads", async () => {
    await start({ trackInteractions: true })
    click(document.querySelector('button.buy')!)
    emitResource(`${location.origin}/rum/ingest?api_key=k`)
    emitResource(`${location.origin}/rum/replay/ingest`)
    emitResource(`${location.origin}/api/v1/rum/config/clicks?api_key=k`)
    await vi.advanceTimersByTimeAsync(3_100)
    expect(dead()).toHaveLength(1)
  })
})
