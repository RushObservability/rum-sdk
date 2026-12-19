import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent, RushRUMConfig } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')
let errors: typeof import('../src/errors')

async function start(overrides: Partial<RushRUMConfig> = {}) {
  vi.resetModules()
  core = await import('../src/core')
  errors = await import('../src/errors')
  core.configure({
    endpoint: '/rum/ingest',
    app: { name: 'errs' },
    beforeSend: (e) => {
      events.push(e)
      return e
    },
    ...overrides,
  })
  errors.initErrors()
}

const attrs = (e: RumEvent) => JSON.parse(e.attributes!)

function uncaught(error: unknown, filename = 'https://app.test/main.js') {
  window.dispatchEvent(new ErrorEvent('error', { error, message: error instanceof Error ? error.message : String(error), filename }))
}

beforeEach(() => {
  events = []
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
})

afterEach(() => {
  errors.destroyErrors()
  core.destroy()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('captureException', () => {
  it('reports a handled error with attributes and the error name as type', async () => {
    await start()
    errors.captureException(new TypeError('bad input'), { feature: 'checkout' })
    expect(events[0]).toMatchObject({ event_type: 'error', error_type: 'TypeError', error_message: 'bad input' })
    expect(attrs(events[0])).toEqual({ handled: true, feature: 'checkout' })
  })

  it('accepts non-Error values', async () => {
    await start()
    errors.captureException('plain string')
    expect(events[0]).toMatchObject({ error_type: 'Error', error_message: 'plain string', error_stack: '' })
  })

  it('works when trackErrors listeners are not installed', async () => {
    await start()
    errors.destroyErrors()
    errors.captureException(new Error('still sent'))
    expect(events).toHaveLength(1)
  })

  it('appends the cause chain as Caused by blocks', async () => {
    await start()
    const root = new RangeError('disk full')
    root.stack = 'RangeError: disk full\n    at write (https://app.test/io.js:1:1)'
    const err = new Error('save failed', { cause: root })
    err.stack = 'Error: save failed\n    at save (https://app.test/app.js:2:2)'
    errors.captureException(err)
    expect(events[0].error_stack).toBe(
      'Error: save failed\n    at save (https://app.test/app.js:2:2)\n' +
        'Caused by: RangeError: disk full\n    at write (https://app.test/io.js:1:1)',
    )
  })
})

describe('uncaught errors', () => {
  it('marks uncaught errors and rejections handled: false', async () => {
    await start()
    uncaught(new Error('boom'))
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'nope' }))
    expect(events.map((e) => attrs(e).handled)).toEqual([false, false])
    expect(events[1]).toMatchObject({ error_type: 'UnhandledRejection', error_message: 'nope' })
  })

  it('rate limits each error type to a burst of 10, refilling 1/s', async () => {
    vi.useFakeTimers()
    await start()
    for (let i = 0; i < 15; i++) errors.captureException(new TypeError(`t${i}`))
    errors.captureException(new RangeError('other type'))
    expect(events.filter((e) => e.error_type === 'TypeError')).toHaveLength(10)
    expect(events.filter((e) => e.error_type === 'RangeError')).toHaveLength(1)
    vi.advanceTimersByTime(2_000)
    for (let i = 0; i < 5; i++) errors.captureException(new TypeError('later'))
    expect(events.filter((e) => e.error_type === 'TypeError')).toHaveLength(12)
  })

  it('drops errors whose frames all come from browser extensions', async () => {
    await start()
    const ext = new Error('ext')
    ext.stack = 'Error: ext\n    at a (chrome-extension://abc/content.js:1:1)\n    at b (moz-extension://def/x.js:2:2)'
    uncaught(ext, 'chrome-extension://abc/content.js')
    const mixed = new Error('mixed')
    mixed.stack = 'Error: mixed\n    at a (chrome-extension://abc/content.js:1:1)\n    at b (https://app.test/main.js:2:2)'
    uncaught(mixed)
    expect(events.map((e) => e.error_message)).toEqual(['mixed'])
  })

  it('keeps extension errors with captureExtensionErrors', async () => {
    await start({ captureExtensionErrors: true })
    const ext = new Error('ext')
    ext.stack = 'Error: ext\n    at a (safari-web-extension://abc/content.js:1:1)'
    uncaught(ext, '')
    expect(events).toHaveLength(1)
  })
})
