import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')
let con: typeof import('../src/console')
const realWarn = console.warn
const realLog = console.log

beforeEach(async () => {
  events = []
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  console.warn = vi.fn()
  console.log = vi.fn()
  vi.resetModules()
  core = await import('../src/core')
  con = await import('../src/console')
  core.configure({
    endpoint: '/rum/ingest',
    app: { name: 'console' },
    beforeSend: (e) => {
      events.push(e)
      console.warn('from beforeSend') // must not recurse
      return e
    },
  })
})

afterEach(() => {
  con.destroyConsole()
  core.destroy()
  console.warn = realWarn
  console.log = realLog
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('console capture', () => {
  it('captures the chosen levels, formats args and still calls the original', async () => {
    const original = console.warn
    con.initConsole(['warn'])
    console.warn('disk', { free: 1 }, new TypeError('x'))
    console.log('not captured')
    expect(original).toHaveBeenCalledWith('disk', { free: 1 }, expect.any(TypeError))
    expect(events).toEqual([
      expect.objectContaining({ event_type: 'console', event_name: 'warn', error_message: 'disk {"free":1} TypeError: x' }),
    ])
  })

  it('truncates messages to 1,000 chars', () => {
    con.initConsole(['log'])
    console.log('y'.repeat(5_000))
    expect(events[0].error_message).toHaveLength(1_000)
  })

  it('limits to 20 events per 10 s', () => {
    vi.useFakeTimers()
    con.initConsole(['warn'])
    for (let i = 0; i < 30; i++) console.warn(i)
    expect(events).toHaveLength(20)
    vi.advanceTimersByTime(10_001)
    console.warn('again')
    expect(events).toHaveLength(21)
  })

  it('restores console methods on destroy', () => {
    const original = console.warn
    con.initConsole(['warn'])
    expect(console.warn).not.toBe(original)
    con.destroyConsole()
    expect(console.warn).toBe(original)
  })
})
