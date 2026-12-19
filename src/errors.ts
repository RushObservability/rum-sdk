import { pushEvent, getConfig } from './core'
import { getLastClick } from './frustration'

// Error click: a JS error within this window of the last click is treated as a
// frustration signal (the click likely triggered the error).
const ERROR_CLICK_WINDOW_MS = 1_000
// Per error_type token bucket: burst of 10, refilling one per second.
const BUCKET_SIZE = 10
const EXTENSION_URL = /^(chrome|moz|safari(-web)?)-extension:/i
const MAX_CAUSES = 5

let bound = false
let onError: ((event: ErrorEvent) => void) | null = null
let onRejection: ((event: PromiseRejectionEvent) => void) | null = null
const buckets = new Map<string, { tokens: number; at: number }>()

/** Emit an error_click frustration event if a recent click preceded this error. */
function maybeEmitErrorClick(): void {
  const last = getLastClick()
  if (!last) return
  const now =
    typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
  if (now - last.ts < ERROR_CLICK_WINDOW_MS) {
    pushEvent({
      event_type: 'frustration',
      interaction_type: 'error_click',
      interaction_target: last.target,
    })
  }
}

function allow(type: string): boolean {
  const now = Date.now()
  const b = buckets.get(type) ?? { tokens: BUCKET_SIZE, at: now }
  b.tokens = Math.min(BUCKET_SIZE, b.tokens + (now - b.at) / 1000)
  b.at = now
  buckets.set(type, b)
  if (b.tokens < 1) return false
  b.tokens -= 1
  return true
}

/** True when every URL in the stack (and the script URL) is a browser extension. */
function fromExtension(stack: string): boolean {
  const urls = stack.match(/[a-z][\w+.-]*:\/\/[^\s)]+/gi) ?? []
  return urls.length > 0 && urls.every((u) => EXTENSION_URL.test(u))
}

/** error.stack followed by one "Caused by: ..." block per error.cause. */
function stackWithCauses(error: Error): string {
  let stack = error.stack ?? ''
  let cause: unknown = (error as { cause?: unknown }).cause
  for (let i = 0; cause != null && i < MAX_CAUSES; i++) {
    if (!(cause instanceof Error)) {
      stack += `\nCaused by: ${String(cause)}`
      break
    }
    const head = String(cause)
    const frames = cause.stack?.startsWith(head) ? cause.stack.slice(head.length + 1) : cause.stack
    stack += `\nCaused by: ${head}${frames ? `\n${frames}` : ''}`
    cause = (cause as { cause?: unknown }).cause
  }
  return stack
}

/** Rate-limit, drop extension noise, then queue an `error` event. */
function report(type: string, message: string, stack: string, attrs: Record<string, unknown>, scriptUrl = ''): boolean {
  if (!getConfig()?.captureExtensionErrors && fromExtension(`${stack}\n${scriptUrl}`)) return false
  if (!allow(type)) return false
  pushEvent({
    event_type: 'error',
    error_message: message,
    error_stack: stack,
    error_type: type,
    attributes: JSON.stringify(attrs),
  })
  return true
}

/** Public API: report a handled error with optional attributes. */
export function captureException(error: unknown, attrs?: Record<string, unknown>): void {
  const e = error instanceof Error ? error : null
  report(e?.name || 'Error', e ? e.message : String(error), e ? stackWithCauses(e) : '', { handled: true, ...attrs })
}

export function initErrors(): void {
  if (bound) return // single set of error listeners per init
  bound = true

  onError = (event: ErrorEvent): void => {
    const e = event.error instanceof Error ? event.error : null
    const reported = report(
      e?.name ?? 'Error',
      event.message || 'Unknown error',
      e ? stackWithCauses(e) : '',
      { handled: false },
      event.filename,
    )
    if (reported) maybeEmitErrorClick()
  }

  onRejection = (event: PromiseRejectionEvent): void => {
    const reason = event.reason
    if (reason instanceof Error) {
      report(reason.name, reason.message, stackWithCauses(reason), { handled: false })
    } else {
      report(
        'UnhandledRejection',
        typeof reason === 'string' ? reason : 'Unhandled promise rejection',
        '',
        { handled: false },
      )
    }
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
}

/** Detach the error/rejection listeners. */
export function destroyErrors(): void {
  if (onError) {
    window.removeEventListener('error', onError)
    onError = null
  }
  if (onRejection) {
    window.removeEventListener('unhandledrejection', onRejection)
    onRejection = null
  }
  buckets.clear()
  bound = false
}
