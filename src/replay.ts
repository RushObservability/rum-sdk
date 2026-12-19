/**
 * Session replay recorder — captures rrweb DOM snapshots and mutation events
 * and streams them in chunks to the Rush replay ingest endpoint.
 *
 * Must be called only after `configure()` (i.e. inside `RushRUM.init`).
 *
 * Privacy is on by default: unless config.replayPrivacy is set to something
 * looser, all inputs AND all text are masked and media is blocked.
 *
 * Only sessions sampled in by sampleRate AND replaySampleRate record. In
 * 'on-error' mode the recorder keeps the last 60-120 s in memory and starts
 * uploading when an error event is captured. Recording pauses after 5 minutes
 * without user input (resuming with a new full snapshot) and stops for good
 * replayMaxDurationMs after it first started in the session.
 */
import type { RushRUMConfig } from './types'
import { getSessionId, isSessionSampled, sessionGet, sessionSet } from './session'
import { hasOptedOut, isSampledIn, setErrorHook, withKey } from './core'
import { sendBatch } from './transport'

const CHUNK_SIZE = 50          // flush after this many events
const FLUSH_INTERVAL_MS = 5_000 // flush every 5 s regardless
const IDLE_MS = 5 * 60_000
const BUFFER_MS = 60_000 // on-error: full snapshot every 60 s, keep the last two segments
const MAX_DURATION_MS = 3_600_000
const REPLAY_SAMPLED_KEY = 'rush_rum_rsmp'
const REPLAY_START_KEY = 'rush_rum_rst'
// rrweb incremental sources that mean someone is there: mouse move/interaction,
// scroll, viewport resize, input, touch move, media interaction, drag.
const USER_INPUT_SOURCES = [1, 2, 3, 4, 5, 6, 7, 12]

// Always-on PII mask + the media elements blocked at the strictest level.
const PII_SELECTOR = '[data-pii]'
const MEDIA_BLOCK_SELECTOR = 'img,video,audio,picture,source,canvas'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Recorder = ((options: Record<string, any>) => (() => void) | undefined) & { takeFullSnapshot?: () => void }

let started = false
let _config: RushRUMConfig | null = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _buffer: any[] = []
let _chunkIdx = 0
let _flushTimer: ReturnType<typeof setInterval> | null = null
let _record: Recorder | null = null
// rrweb's record() returns a stop function; captured so destroy() can call it.
let _stopRecording: (() => void) | null = null
let _buffering = false // on-error mode, before the first error
let _segmentStart = 0 // index in _buffer of the latest full-snapshot segment
let _idle = false
let _lastInput = 0
let _startedAt = 0

let _onVisibility: (() => void) | null = null
let _onPageHide: (() => void) | null = null

function replayEndpoint(): string {
  const cfg = _config!
  if (cfg.replayEndpoint) return cfg.replayEndpoint
  // Derive from the event ingest endpoint: replace /rum/ingest with /rum/replay/ingest
  return cfg.endpoint.replace(/\/rum\/ingest$/, '/rum/replay/ingest')
}

/** Join non-empty CSS selectors into one comma-separated selector string. */
function joinSelectors(...parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => !!p && p.length > 0).join(',')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sendChunk(events: any[], unloading: boolean): void {
  if (!_config || events.length === 0 || hasOptedOut()) return
  const payload = {
    session_id: getSessionId(),
    app_name: _config.app.name,
    chunk_idx: _chunkIdx++,
    events,
  }
  // Same retry/backoff as event batches, but no offline buffer. Keepalive only
  // on unload (the shared transport bounds its 64 KiB budget); compression is
  // async, so skip it when the page is going away.
  void sendBatch(
    withKey(replayEndpoint(), _config.apiKey),
    JSON.stringify(payload),
    _config.compress === true && !unloading,
    unloading,
    false,
  )
}

function flushBuffer(unloading = false): void {
  if (_buffer.length === 0 || _buffering) return
  sendChunk(_buffer.splice(0), unloading)
}

/**
 * Map the privacy level + extra selectors to rrweb record() options.
 * - 'mask' (default): maskAllInputs + mask all text + block media.
 * - 'mask-user-input': maskAllInputs only.
 * - 'allow': no masking.
 * [data-pii] is always masked. replayUnmaskSelector overrides masking.
 */
function buildRecordOptions(cfg: RushRUMConfig): {
  maskAllInputs: boolean
  maskTextSelector: string
  blockSelector: string
} {
  const level = cfg.replayPrivacy ?? 'mask'

  let maskAllInputs = true
  let maskText = false
  let blockMedia = false
  if (level === 'mask') {
    maskAllInputs = true
    maskText = true
    blockMedia = true
  } else if (level === 'mask-user-input') {
    maskAllInputs = true
    maskText = false
  } else {
    // 'allow'
    maskAllInputs = false
    maskText = false
  }

  // Text masking: '*' masks everything; otherwise mask only PII + caller's
  // extra selector. The always-on [data-pii] is included regardless of level.
  const maskTextSelector = maskText
    ? '*'
    : joinSelectors(PII_SELECTOR, cfg.replayMaskSelector)

  const blockSelector = joinSelectors(
    blockMedia ? MEDIA_BLOCK_SELECTOR : undefined,
    cfg.replayBlockSelector,
  )

  return { maskAllInputs, maskTextSelector, blockSelector }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onRecordedEvent(event: any): void {
  const cfg = _config!
  if (event.type === 3 && USER_INPUT_SOURCES.includes(event.data?.source)) {
    _lastInput = Date.now()
    if (_idle) {
      // Back from idle: what changed meanwhile was dropped, so start over from
      // a fresh full snapshot (it re-enters this function).
      _idle = false
      _record?.takeFullSnapshot?.()
      return
    }
  }
  if (_idle) return
  // Let the caller scrub or drop replay events before buffering.
  if (cfg.replayBeforeAddEvent) {
    try {
      const result = cfg.replayBeforeAddEvent(event)
      if (result === null) return
      event = result ?? event
    } catch {
      /* ignore a misbehaving hook */
    }
  }
  // On-error ring buffer: a Meta event (type 4) opens each full-snapshot
  // segment; keep only the previous and the current segment.
  if (_buffering && event.type === 4) {
    _buffer.splice(0, _segmentStart)
    _segmentStart = _buffer.length
  }
  _buffer.push(event)
  // rrweb type 2 is a full DOM snapshot. Send it while the page is active
  // instead of holding a potentially large snapshot until unload.
  if (event.type === 2 || _buffer.length >= CHUNK_SIZE) flushBuffer()
}

function startRecorder(): void {
  const cfg = _config
  if (!cfg || !_record) return
  const opts = buildRecordOptions(cfg)
  const unmask = cfg.replayUnmaskSelector
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recordOptions: Record<string, any> = {
    emit: onRecordedEvent,
    maskAllInputs: opts.maskAllInputs,
    sampling: { mousemove: 50, scroll: 150, input: 'last' },
  }
  if (_buffering) recordOptions.checkoutEveryNms = BUFFER_MS
  if (opts.maskTextSelector) recordOptions.maskTextSelector = opts.maskTextSelector
  if (opts.blockSelector) recordOptions.blockSelector = opts.blockSelector
  // rrweb (alpha) has no native unmask selector. When text masking is on
  // (maskTextSelector === '*'), approximate unmask by returning original text
  // for nodes matching the unmask selector and masking everything else.
  if (unmask && opts.maskTextSelector === '*') {
    recordOptions.maskTextFn = (text: string, el: Element | null): string => {
      try {
        if (el && el.matches && el.matches(unmask)) return text
      } catch {
        /* invalid selector — fall through to masked */
      }
      return text.replace(/\S/g, '*')
    }
  }
  _stopRecording = _record(recordOptions) ?? null
}

function stopRecorder(): void {
  try {
    _stopRecording?.()
  } catch {
    /* ignore */
  }
  _stopRecording = null
}

/** on-error mode: an error was captured — ship the ring buffer and stream from now on. */
function onErrorCaptured(): void {
  if (!_buffering) return
  _buffering = false
  setErrorHook(null)
  flushBuffer()
  // Restart without periodic checkouts; this emits a fresh full snapshot.
  if (_stopRecording) {
    stopRecorder()
    startRecorder()
  }
}

function tick(): void {
  if (Date.now() - _startedAt > (_config?.replayMaxDurationMs ?? MAX_DURATION_MS)) {
    stopRecorder()
    flushBuffer()
    if (_flushTimer) clearInterval(_flushTimer)
    _flushTimer = null
    return
  }
  if (!_idle && Date.now() - _lastInput > IDLE_MS) _idle = true
  flushBuffer()
}

export function initReplay(config: RushRUMConfig): void {
  if (started || !isSampledIn() || hasOptedOut()) return
  if (!isSessionSampled(config.replaySampleRate ?? 1, REPLAY_SAMPLED_KEY)) return
  const now = Date.now()
  const startedAt = Number(sessionGet(REPLAY_START_KEY)) || now
  if (now - startedAt > (config.replayMaxDurationMs ?? MAX_DURATION_MS)) return
  sessionSet(REPLAY_START_KEY, String(startedAt))

  started = true // idempotent: one recorder per init
  _config = config
  _startedAt = startedAt
  _lastInput = now
  _idle = false
  _buffering = config.replayMode === 'on-error'
  _segmentStart = 0
  if (_buffering) setErrorHook(onErrorCaptured)

  // Dynamically import rrweb so it doesn't bloat pages that don't enable replay
  import('rrweb').then(({ record }) => {
    if (!started) return // destroyed before the import resolved
    _record = record as Recorder
    startRecorder()
  }).catch(() => {
    // rrweb not installed — replay silently disabled
  })

  _flushTimer = setInterval(tick, FLUSH_INTERVAL_MS)

  _onVisibility = () => {
    if (document.visibilityState === 'hidden') flushBuffer(true)
  }
  _onPageHide = () => flushBuffer(true)
  document.addEventListener('visibilitychange', _onVisibility)
  window.addEventListener('pagehide', _onPageHide)
}

/** Stop the rrweb recorder, flush remaining events, and detach listeners/timers. */
export function destroyReplay(): void {
  stopRecorder()
  if (_buffering) setErrorHook(null)
  if (_flushTimer) {
    clearInterval(_flushTimer)
    _flushTimer = null
  }
  flushBuffer()
  if (typeof document !== 'undefined' && _onVisibility) {
    document.removeEventListener('visibilitychange', _onVisibility)
  }
  if (typeof window !== 'undefined' && _onPageHide) {
    window.removeEventListener('pagehide', _onPageHide)
  }
  _onVisibility = null
  _onPageHide = null
  // An unsent on-error ring buffer (still _buffering) was not flushed above.
  _buffer = []
  _buffering = false
  _config = null
  _record = null
  started = false
}
