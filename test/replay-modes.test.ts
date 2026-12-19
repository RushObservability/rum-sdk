import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RushRUMConfig } from '../src/types'

const recorder = vi.hoisted(() => {
  const record = Object.assign(vi.fn(), { takeFullSnapshot: vi.fn() })
  return { record, stop: vi.fn() }
})
vi.mock('rrweb', () => ({ record: recorder.record }))

let core: typeof import('../src/core')
let replay: typeof import('../src/replay')
let emit: (event: unknown) => void

const uploads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/rum/replay/ingest'))
const uploadedEvents = () => uploads().flatMap(([, init]) => JSON.parse(init!.body as string).events)

async function start(overrides: Partial<RushRUMConfig> = {}) {
  core = await import('../src/core')
  replay = await import('../src/replay')
  const config: RushRUMConfig = { endpoint: '/rum/ingest', app: { name: 'replay' }, trackSessionReplay: true, ...overrides }
  core.configure(config)
  replay.initReplay(config)
  await vi.dynamicImportSettled()
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  sessionStorage.clear()
  localStorage.clear()
  recorder.record.mockImplementation((options) => {
    emit = options.emit
    return recorder.stop
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
})

afterEach(() => {
  replay.destroyReplay()
  core.destroy()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('replay sampling', () => {
  it('does not record sessions that sampleRate dropped', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9)
    await start({ sampleRate: 0.5 })
    expect(recorder.record).not.toHaveBeenCalled()
  })

  it('applies replaySampleRate once per session on top of the session sample', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9)
    await start({ replaySampleRate: 0.5 })
    expect(recorder.record).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('rush_rum_rsmp')).toBe('0')
  })

  it('does not record when opted out', async () => {
    await start({ optOutByDefault: true })
    expect(recorder.record).not.toHaveBeenCalled()
  })

  it('passes rrweb sampling options', async () => {
    await start()
    expect(recorder.record.mock.calls[0][0].sampling).toEqual({ mousemove: 50, scroll: 150, input: 'last' })
    expect(recorder.record.mock.calls[0][0].checkoutEveryNms).toBeUndefined()
  })
})

describe('replay uploads', () => {
  it('adds api_key and gzips chunks when compress is on', async () => {
    await start({ apiKey: 'k1', compress: true })
    emit({ type: 2, data: {} })
    await vi.waitFor(() => expect(uploads()).toHaveLength(1))
    const [url, init] = uploads()[0]
    expect(url).toBe('/rum/replay/ingest?api_key=k1')
    expect((init!.headers as Record<string, string>)['Content-Encoding']).toBe('gzip')
  })

  it('retries a failed chunk', async () => {
    await start()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
    emit({ type: 2, data: {} })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(uploads()).toHaveLength(2)
  })
})

describe('on-error mode', () => {
  it('keeps a ring buffer of full-snapshot segments until an error is captured', async () => {
    await start({ replayMode: 'on-error' })
    expect(recorder.record.mock.calls[0][0].checkoutEveryNms).toBe(60_000)
    for (const seg of ['a', 'b', 'c']) {
      emit({ type: 4, data: { seg } })
      emit({ type: 2, data: { seg } })
      emit({ type: 3, data: { seg, source: 0 } })
    }
    await vi.advanceTimersByTimeAsync(10_000)
    window.dispatchEvent(new Event('pagehide'))
    expect(uploads()).toHaveLength(0)

    core.pushEvent({ event_type: 'error', error_message: 'boom' })
    // Segment 'a' was dropped; 'b' and 'c' (60-120 s of history) are shipped.
    expect(uploadedEvents().map((e: any) => e.data.seg)).toEqual(['b', 'b', 'b', 'c', 'c', 'c'])
    // The recorder restarts without periodic checkouts and streams from now on.
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    expect(recorder.record).toHaveBeenCalledTimes(2)
    expect(recorder.record.mock.calls[1][0].checkoutEveryNms).toBeUndefined()
    emit({ type: 2, data: { seg: 'after' } })
    expect(uploadedEvents().at(-1).data.seg).toBe('after')
  })

  it('drops the unsent ring buffer on destroy', async () => {
    await start({ replayMode: 'on-error' })
    emit({ type: 2, data: {} })
    replay.destroyReplay()
    expect(uploads()).toHaveLength(0)
  })
})

describe('idle and max duration', () => {
  it('pauses after 5 minutes without input and resumes with a full snapshot', async () => {
    await start()
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 5_000)
    vi.mocked(fetch).mockClear()
    emit({ type: 3, data: { source: 0 } }) // mutation while idle: dropped
    emit({ type: 3, data: { source: 2 } }) // click: resume
    expect(recorder.record.takeFullSnapshot).toHaveBeenCalledTimes(1)
    emit({ type: 3, data: { source: 0, after: true } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(uploadedEvents()).toEqual([{ type: 3, data: { source: 0, after: true } }])
  })

  it('stops after replayMaxDurationMs and stays off for the rest of the session', async () => {
    await start({ replayMaxDurationMs: 60_000 })
    await vi.advanceTimersByTimeAsync(65_000)
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    replay.destroyReplay()
    recorder.record.mockClear()
    replay.initReplay({ endpoint: '/rum/ingest', app: { name: 'replay' }, replayMaxDurationMs: 60_000 })
    await vi.dynamicImportSettled()
    expect(recorder.record).not.toHaveBeenCalled()
  })
})
