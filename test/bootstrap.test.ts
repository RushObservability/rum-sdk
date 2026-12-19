import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent, RushRUMConfig } from '../src/types'

let rum: ReturnType<typeof import('../src/bootstrap').makeRushRUM>
let core: typeof import('../src/core')
let events: RumEvent[]
const replay = { init: vi.fn(), destroy: vi.fn() }

const configUrl = 'https://example.test/api/v1/rum/config/shop%20app?api_key=k1'
const configCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/rum/config/'))
const ingestBodies = () =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/rum/ingest')).map(([, i]) => JSON.parse(i!.body as string))

function config(overrides: Partial<RushRUMConfig> = {}): RushRUMConfig {
  return {
    endpoint: 'https://example.test/api/v1/rum/ingest',
    app: { name: 'shop app' },
    apiKey: 'k1',
    trackWebVitals: false,
    trackErrors: false,
    trackPageViews: false,
    trackLongTasks: false,
    beforeSend: (e) => (events.push(e), e),
    ...overrides,
  }
}

function remote(body: unknown) {
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).includes('/rum/config/') ? new Response(JSON.stringify(body), { status: 200 }) : new Response(null, { status: 204 }),
  )
}

beforeEach(async () => {
  events = []
  sessionStorage.clear()
  localStorage.clear()
  vi.resetModules()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  const { makeRushRUM } = await import('../src/bootstrap')
  core = await import('../src/core')
  rum = makeRushRUM(replay)
})

afterEach(() => {
  rum.destroy()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('remote config', () => {
  it('fetches overrides from the ingest origin with the api key and applies them', async () => {
    remote({ enabled: true, sample_rate: null, replay_enabled: true, replay_sample_rate: 0.5, replay_mode: 'on-error', replay_privacy: 'allow' })
    rum.init(config({ remoteConfig: true }))
    expect(core.isInitialized()).toBe(false)
    await vi.waitFor(() => expect(core.isInitialized()).toBe(true))
    expect(configCalls()[0][0]).toBe(configUrl)
    expect(replay.init).toHaveBeenCalledWith(
      expect.objectContaining({ trackSessionReplay: true, replaySampleRate: 0.5, replayMode: 'on-error', replayPrivacy: 'allow' }),
    )
  })

  it('stays off when the server disables the app, and caches the answer for the session', async () => {
    remote({ enabled: false })
    rum.init(config({ remoteConfig: true }))
    await vi.waitFor(() => expect(configCalls()).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 0))
    expect(core.isInitialized()).toBe(false)
    rum.destroy()
    rum.init(config({ remoteConfig: true }))
    await new Promise((r) => setTimeout(r, 0))
    expect(configCalls()).toHaveLength(1)
    expect(core.isInitialized()).toBe(false)
  })

  it('falls back to local config after a 1.5 s timeout or a failed request', async () => {
    vi.useFakeTimers()
    vi.mocked(fetch).mockImplementationOnce(
      (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
    )
    rum.init(config({ remoteConfig: true, sampleRate: 1 }))
    await vi.advanceTimersByTimeAsync(1_499)
    expect(core.isInitialized()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(core.isInitialized()).toBe(true)
    expect(sessionStorage.getItem('rush_rum_rcfg')).toBeNull() // failures are not cached
  })

  it('does not fetch when remoteConfig is off', () => {
    rum.init(config())
    expect(configCalls()).toHaveLength(0)
    expect(core.isInitialized()).toBe(true)
  })
})

describe('public API', () => {
  it('setUser with traits emits one identify event with scalar traits only', () => {
    rum.init(config())
    rum.setUser({ id: 'u1', plan: 'pro', seats: 3, admin: false, nested: { x: 1 } })
    rum.setUser({ id: 'u1' })
    const identify = events.filter((e) => e.event_type === 'identify')
    expect(identify).toHaveLength(1)
    expect(JSON.parse(identify[0].attributes!)).toEqual({ plan: 'pro', seats: 3, admin: false })
    const traits = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`t${i}`, i]))
    rum.setUser({ id: 'u2', ...traits })
    expect(Object.keys(JSON.parse(events.at(-1)!.attributes!))).toHaveLength(20)
    rum.flush()
    expect(ingestBodies().at(-1).meta.user_id).toBe('u2')
  })

  it('optOut stops replay and optIn restarts it', () => {
    rum.init(config({ trackSessionReplay: true }))
    expect(replay.init).toHaveBeenCalledTimes(1)
    rum.optOut()
    expect(rum.hasOptedOut()).toBe(true)
    expect(replay.destroy).toHaveBeenCalledTimes(1)
    rum.optIn()
    expect(rum.hasOptedOut()).toBe(false)
    expect(replay.init).toHaveBeenCalledTimes(2)
  })

  it('propagates traces without trackResources and captures console when asked', async () => {
    const warn = console.warn
    console.warn = vi.fn()
    const appFetch = vi.mocked(fetch)
    rum.init(config({ propagateTraces: { origins: [/api\.test/] }, trackConsole: true }))
    await fetch('https://api.test/x')
    expect(new Headers(appFetch.mock.calls.at(-1)![1]!.headers).get('traceparent')).toBeTruthy()
    console.warn('careful')
    console.log('ignored')
    expect(events.map((e) => e.event_type)).toEqual(['console'])
    rum.destroy()
    console.warn = warn
  })

  it('exposes captureException', () => {
    rum.init(config())
    rum.captureException(new Error('handled'), { where: 'cart' })
    expect(JSON.parse(events[0].attributes!)).toEqual({ handled: true, where: 'cart' })
  })
})
