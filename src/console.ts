import { pushEvent } from './core'
import type { ConsoleLevel } from './types'

const MAX_MESSAGE = 1_000
// Shared budget across levels: at most 20 console events per 10 s window.
const LIMIT = 20
const WINDOW_MS = 10_000

const originals: Partial<Record<ConsoleLevel, (...args: unknown[]) => void>> = {}
let windowStart = 0
let count = 0
let busy = false // a beforeSend hook that logs must not recurse

function format(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a
      if (a instanceof Error) return `${a.name}: ${a.message}`
      try {
        return JSON.stringify(a) ?? String(a)
      } catch {
        return String(a)
      }
    })
    .join(' ')
    .slice(0, MAX_MESSAGE)
}

export function initConsole(levels: ConsoleLevel[]): void {
  for (const level of levels) {
    if (originals[level] || typeof console[level] !== 'function') continue
    const original = console[level]
    originals[level] = original
    console[level] = (...args: unknown[]) => {
      original.apply(console, args)
      if (busy) return
      const now = Date.now()
      if (now - windowStart > WINDOW_MS) {
        windowStart = now
        count = 0
      }
      if (++count > LIMIT) return
      busy = true
      try {
        pushEvent({ event_type: 'console', event_name: level, error_message: format(args) })
      } finally {
        busy = false
      }
    }
  }
}

export function destroyConsole(): void {
  for (const level of Object.keys(originals) as ConsoleLevel[]) {
    console[level] = originals[level]!
    delete originals[level]
  }
  count = 0
  windowStart = 0
}
