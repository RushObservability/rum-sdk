import { pushEvent, getConfig, sanitizeUrl, hasOptedOut } from './core'
import { isInternalRequest } from './network'
import { getSessionId } from './session'
import type { RushRUMConfig } from './types'

const MAX_BODY_CHARS = 10_240
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|proxy-authorization)$|token|secret|key/i
const SENSITIVE_FIELD = /pass|secret|token|card|ssn/i
// Response bodies worth reading; never streams (event-stream) or binary.
const TEXT_BODY = /json|text\/(?!event-stream)|xml|javascript|form-urlencoded/i

let patched = false

/**
 * Wrap fetch/XHR once. Trace propagation runs for matching origins whenever it
 * is configured; resource events are only emitted when trackResources is on.
 */
export function initResources(): void {
  if (patched) return // never double-wrap fetch/XHR
  patched = true
  patchFetch()
  patchXHR()
}

function shouldTraceOrigin(url: string): boolean {
  const cfg = getConfig()
  if (!cfg?.propagateTraces?.origins || hasOptedOut()) return false
  let abs = url
  try {
    abs = new URL(url, location.href).href // fetch('/api') must match an origin pattern
  } catch { /* unparsable → test as given */ }
  return cfg.propagateTraces.origins.some((re) => re.test(abs))
}

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * Add traceparent (only when the app has not set one) and baggage session.id.
 * Returns the [traceId, spanId] the request carries, so the resource event
 * links to the app's own trace when it set traceparent itself.
 */
function propagate(
  traceparent: string | null,
  baggage: string | null,
  set: (name: string, value: string) => void,
): [string, string] {
  const m = traceparent?.match(/^[\da-f]{2}-([\da-f]{32})-([\da-f]{16})-/)
  const ids: [string, string] = m ? [m[1], m[2]] : traceparent ? ['', ''] : [randomHex(16), randomHex(8)]
  if (!traceparent) set('traceparent', `00-${ids[0]}-${ids[1]}-01`)
  set('baggage', `${baggage ? `${baggage},` : ''}session.id=${getSessionId()}`)
  return ids
}

function urlPath(url: string): string {
  try {
    return new URL(url, location.href).pathname
  } catch {
    return sanitizeUrl(url)
  }
}

export function redactHeaders(entries: Iterable<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of entries) {
    out[name.toLowerCase()] = SENSITIVE_HEADER.test(name) ? '[REDACTED]' : value
  }
  return out
}

/** Redact sensitive JSON keys, then cap at 10 KB. Non-string bodies are skipped. */
export function redactBody(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined
  let text = body
  try {
    text = JSON.stringify(JSON.parse(body), (k, v) => (k && SENSITIVE_FIELD.test(k) ? '[REDACTED]' : v))
  } catch { /* not JSON — keep as is */ }
  return text.slice(0, MAX_BODY_CHARS)
}

/** `start` is the performance.now() at send; the event is stamped then, not at the response. */
function emit(url: string, start: number, durationMs: number, ids: [string, string], attrs: Record<string, unknown>, error?: string): void {
  pushEvent({
    event_type: 'resource',
    timestamp: Math.round((performance.timeOrigin + start) * 1_000_000),
    event_name: sanitizeUrl(url),
    duration_ms: durationMs,
    trace_id: ids[0],
    span_id: ids[1],
    attributes: JSON.stringify(attrs),
    ...(error !== undefined ? { error_message: error, error_type: 'NetworkError' } : {}),
  })
}

function patchFetch(): void {
  const origFetch = window.fetch.bind(window)

  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (isInternalRequest(init)) return origFetch(input, init)
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const request = typeof input === 'string' || input instanceof URL ? undefined : input
    const method = init?.method ?? request?.method ?? 'GET'
    const cfg = getConfig()
    const capture: NonNullable<RushRUMConfig['networkCapture']> = (cfg?.trackResources && cfg.networkCapture) || {}
    const start = performance.now()

    let ids: [string, string] = ['', '']
    const trace = shouldTraceOrigin(url)
    // Explicit init.headers replaces Request headers, including an empty set.
    // Otherwise inherit them without mutating the caller's Request/Headers.
    const headers = trace || capture.headers ? new Headers(init?.headers !== undefined ? init.headers : request?.headers) : null
    if (trace && headers) {
      ids = propagate(headers.get('traceparent'), headers.get('baggage'), (k, v) => headers.set(k, v))
      init = { ...init, headers }
    }

    const attrs: Record<string, unknown> = { method, status: 0, url_path: urlPath(url) }
    if (headers && capture.headers) attrs.request_headers = redactHeaders(headers)
    if (capture.bodies) attrs.request_body = redactBody(init?.body)

    try {
      const response = await origFetch(input, init)
      if (getConfig()?.trackResources) {
        const durationMs = performance.now() - start
        attrs.status = response.status
        if (capture.headers) attrs.response_headers = redactHeaders(response.headers)
        if (capture.bodies && TEXT_BODY.test(response.headers.get('content-type') ?? '')) {
          // Read a clone so the app still owns the body; never block the app.
          response.clone().text().then(
            (text) => emit(url, start, durationMs, ids, { ...attrs, response_body: redactBody(text) }),
            () => emit(url, start, durationMs, ids, attrs),
          )
        } else {
          emit(url, start, durationMs, ids, attrs)
        }
      }
      return response
    } catch (err) {
      if (getConfig()?.trackResources) {
        emit(url, start, performance.now() - start, ids, attrs, err instanceof Error ? err.message : 'fetch failed')
      }
      throw err
    }
  }
}

type TrackedXHR = XMLHttpRequest & {
  __wide_url?: string
  __wide_method?: string
  __rush_headers?: Record<string, string>
}

function patchXHR(): void {
  const proto = XMLHttpRequest.prototype
  const origOpen = proto.open
  const origSend = proto.send
  const origSetHeader = proto.setRequestHeader

  proto.open = function (this: TrackedXHR, method: string, url: string | URL, ...rest: any[]) {
    this.__wide_url = typeof url === 'string' ? url : url.href
    this.__wide_method = method
    this.__rush_headers = {}
    return origOpen.apply(this, [method, url, ...rest] as any)
  }

  // XHR has no request-header getter; remember them (combined like the browser does).
  proto.setRequestHeader = function (this: TrackedXHR, name: string, value: string) {
    const h = (this.__rush_headers ??= {})
    const key = name.toLowerCase()
    h[key] = h[key] ? `${h[key]}, ${value}` : value
    return origSetHeader.call(this, name, value)
  }

  proto.send = function (this: TrackedXHR, body?: any) {
    if (isInternalRequest(this)) return origSend.call(this, body)
    const url = this.__wide_url ?? ''
    const method = this.__wide_method ?? 'GET'
    const sent = this.__rush_headers ?? {}
    const start = performance.now()

    let ids: [string, string] = ['', '']
    // The browser appends a repeated baggage header to the app's value.
    if (shouldTraceOrigin(url)) ids = propagate(sent.traceparent ?? null, null, (k, v) => this.setRequestHeader(k, v))

    const cfg = getConfig()
    if (cfg?.trackResources) {
      const capture = cfg.networkCapture ?? {}
      let failed = false
      const fail = () => { failed = true }
      this.addEventListener('error', fail)
      this.addEventListener('timeout', fail)
      this.addEventListener('loadend', () => {
        const attrs: Record<string, unknown> = { method, status: this.status, url_path: urlPath(url) }
        if (capture.headers) {
          attrs.request_headers = redactHeaders(Object.entries(sent))
          attrs.response_headers = redactHeaders(
            this.getAllResponseHeaders()
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line): [string, string] => {
                const i = line.indexOf(':')
                return [line.slice(0, i).trim(), line.slice(i + 1).trim()]
              }),
          )
        }
        if (capture.bodies) {
          attrs.request_body = redactBody(body)
          const type = this.responseType
          attrs.response_body = redactBody(
            type === '' || type === 'text' ? this.responseText : type === 'json' ? JSON.stringify(this.response) : undefined,
          )
        }
        emit(url, start, performance.now() - start, ids, attrs, failed ? 'XHR network error' : undefined)
      })
    }

    return origSend.call(this, body)
  }
}
