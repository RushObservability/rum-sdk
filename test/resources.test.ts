import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent, RushRUMConfig } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')
let appFetch: ReturnType<typeof vi.fn>

/** Minimal XHR stand-in: records headers and finishes on send(). */
class FakeXHR extends EventTarget {
  static last: FakeXHR
  headers: [string, string][] = []
  status = 0
  responseType = ''
  responseText = ''
  response: unknown = ''
  respond = { status: 200, body: '{"ok":true}', headers: 'content-type: application/json\r\nset-cookie: s=1' }
  open() {}
  setRequestHeader(name: string, value: string) {
    this.headers.push([name, value])
  }
  getAllResponseHeaders() {
    return this.respond.headers
  }
  send() {
    FakeXHR.last = this
    this.status = this.respond.status
    this.responseText = this.respond.body
    this.dispatchEvent(new Event('loadend'))
  }
}

async function start(overrides: Partial<RushRUMConfig> = {}) {
  vi.resetModules()
  core = await import('../src/core')
  const { initResources } = await import('../src/resources')
  core.configure({
    endpoint: '/rum/ingest',
    app: { name: 'res' },
    propagateTraces: { origins: [/api\.test/] },
    beforeSend: (e) => {
      events.push(e)
      return e
    },
    ...overrides,
  })
  initResources()
}

const sentHeaders = () => new Headers(appFetch.mock.calls.at(-1)![1]?.headers)
const attrs = (e: RumEvent) => JSON.parse(e.attributes!)

beforeEach(() => {
  events = []
  sessionStorage.clear()
  localStorage.clear()
  appFetch = vi.fn(async () =>
    new Response('{"user":"a","password":"hunter2"}', { status: 201, headers: { 'content-type': 'application/json', 'x-trace-token': 't' } }),
  )
  vi.stubGlobal('fetch', appFetch)
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
})

afterEach(() => {
  core.destroy()
  vi.unstubAllGlobals()
})

describe('trace propagation', () => {
  it('adds traceparent and baggage even when trackResources is off', async () => {
    await start()
    await fetch('https://api.test/users')
    const h = sentHeaders()
    expect(h.get('traceparent')).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
    expect(h.get('baggage')).toBe(`session.id=${sessionStorage.getItem('rush_rum_sid')}`)
    expect(events).toEqual([])
  })

  it('never overwrites an app traceparent, links to it and appends to baggage', async () => {
    await start({ trackResources: true })
    const tp = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
    await fetch('https://api.test/users', { headers: { traceparent: tp, baggage: 'tenant=acme' } })
    const h = sentHeaders()
    expect(h.get('traceparent')).toBe(tp)
    expect(h.get('baggage')).toMatch(/^tenant=acme,session\.id=[0-9a-f-]{36}$/)
    expect(events[0]).toMatchObject({ trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) })
  })

  it('matches relative fetch and XHR URLs against the page origin', async () => {
    const origin = new RegExp(`^${location.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`)
    await start({ propagateTraces: { origins: [origin] } })
    await fetch('/gw/articles')
    expect(sentHeaders().get('traceparent')).toMatch(/^00-/)
    const xhr = new XMLHttpRequest()
    xhr.open('GET', '/gw/x')
    xhr.send()
    expect((xhr as unknown as FakeXHR).headers.map(([n]) => n)).toContain('traceparent')
  })

  it('skips non-matching origins and opted-out users', async () => {
    await start()
    await fetch('https://other.test/x')
    expect(sentHeaders().get('traceparent')).toBeNull()
    core.optOut()
    await fetch('https://api.test/users')
    expect(sentHeaders().get('baggage')).toBeNull()
  })

  it('propagates on XHR without overwriting an app traceparent', async () => {
    await start()
    const xhr = new XMLHttpRequest()
    xhr.open('GET', 'https://api.test/x')
    xhr.setRequestHeader('traceparent', 'app-value')
    xhr.send()
    const names = (xhr as unknown as FakeXHR).headers.map(([n]) => n)
    expect(names.filter((n) => n === 'traceparent')).toHaveLength(1)
    expect(names).toContain('baggage')
  })
})

describe('resource events', () => {
  it('records method, status and the path without host or query', async () => {
    await start({ trackResources: true })
    await fetch('https://api.test/users/1?token=x', { method: 'PUT' })
    expect(events[0].event_name).toBe('https://api.test/users/1')
    expect(attrs(events[0])).toEqual({ method: 'PUT', status: 201, url_path: '/users/1' })
  })

  it('stamps the event at the request start so its span encloses backend spans', async () => {
    await start({ trackResources: true })
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValue(1_250)
    await fetch('https://api.test/users')
    now.mockRestore()
    expect(events[0].duration_ms).toBe(250)
    expect(events[0].timestamp).toBe(Math.round((performance.timeOrigin + 1_000) * 1_000_000))
  })

  it('keeps NetworkError with status 0 on failed fetches', async () => {
    await start({ trackResources: true })
    appFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(fetch('https://api.test/down')).rejects.toThrow('Failed to fetch')
    expect(events[0]).toMatchObject({ error_type: 'NetworkError', error_message: 'Failed to fetch' })
    expect(attrs(events[0]).status).toBe(0)
  })

  it('captures redacted headers and bodies only when networkCapture is on', async () => {
    await start({ trackResources: true, networkCapture: { headers: true, bodies: true } })
    await fetch('https://api.test/login', {
      method: 'POST',
      headers: { Authorization: 'Bearer x', 'X-Api-Key': 'k', 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: 'a', nested: { cardNumber: '4111' } }),
    })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const a = attrs(events[0])
    expect(a.request_headers).toMatchObject({ authorization: '[REDACTED]', 'x-api-key': '[REDACTED]', 'content-type': 'application/json' })
    expect(a.response_headers).toMatchObject({ 'content-type': 'application/json', 'x-trace-token': '[REDACTED]' })
    expect(JSON.parse(a.request_body)).toEqual({ user: 'a', nested: { cardNumber: '[REDACTED]' } })
    expect(JSON.parse(a.response_body)).toEqual({ user: 'a', password: '[REDACTED]' })
  })

  it('does not read streaming response bodies', async () => {
    await start({ trackResources: true, networkCapture: { bodies: true } })
    appFetch.mockResolvedValueOnce(new Response('data: 1', { headers: { 'content-type': 'text/event-stream' } }))
    await fetch('https://api.test/stream')
    expect(attrs(events[0]).response_body).toBeUndefined()
    expect(attrs(events[0]).request_headers).toBeUndefined()
  })

  it('captures XHR status, headers and bodies', async () => {
    await start({ trackResources: true, networkCapture: { headers: true, bodies: true } })
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/save?x=1')
    xhr.setRequestHeader('Cookie', 'c=1')
    xhr.send('{"secret":"s","ok":1}')
    const a = attrs(events[0])
    expect(a).toMatchObject({ method: 'POST', status: 200, url_path: '/api/save' })
    expect(a.request_headers).toEqual({ cookie: '[REDACTED]' })
    expect(a.response_headers).toEqual({ 'content-type': 'application/json', 'set-cookie': '[REDACTED]' })
    expect(JSON.parse(a.request_body)).toEqual({ secret: '[REDACTED]', ok: 1 })
    expect(a.response_body).toBe('{"ok":true}')
  })
})

describe('redactBody', () => {
  it('truncates to 10 KB and leaves non-JSON text alone', async () => {
    const { redactBody } = await import('../src/resources')
    expect(redactBody('x'.repeat(20_000))).toHaveLength(10_240)
    expect(redactBody('password=1')).toBe('password=1')
    expect(redactBody(new Blob(['x']))).toBeUndefined()
  })
})
