export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error'

export interface RushRUMConfig {
  endpoint: string
  app: { name: string; version?: string }
  environment?: string
  user?: () => { id?: string } | null
  /**
   * Browser-safe RUM key. Sent as `?api_key=` on the ingest, replay and remote
   * config URLs (a query param keeps sendBeacon working and avoids preflight).
   */
  apiKey?: string
  /**
   * Fraction of sessions to record, 0..1 (default 1). The decision is made ONCE
   * per session and applied to every event in it — so sessions stay coherent
   * (you never keep a pageview but drop its errors).
   */
  sampleRate?: number
  trackWebVitals?: boolean
  trackErrors?: boolean
  trackInteractions?: boolean
  /** fetch/XHR timing events (not PerformanceResourceTiming entries). */
  trackResources?: boolean
  trackPageViews?: boolean
  /**
   * Add `traceparent` (never overwriting one the app set) and
   * `baggage: session.id=<id>` to fetch/XHR requests whose URL matches. Works
   * whether or not trackResources is on.
   */
  propagateTraces?: { origins: RegExp[] }
  /** Opt-in request/response headers and bodies on resource events (redacted). */
  networkCapture?: { headers?: boolean; bodies?: boolean }
  /** Emit a `heatmap` event for every click (any element). Default false. */
  trackHeatmaps?: boolean
  /** Capture console calls; `true` means ['warn', 'error']. Default off. */
  trackConsole?: boolean | ConsoleLevel[]
  /** Keep errors whose stack frames all come from browser extensions. Default false. */
  captureExtensionErrors?: boolean
  /** Fetch per-app overrides from `{origin}/api/v1/rum/config/{app}` once per session. Default false. */
  remoteConfig?: boolean
  /** Start opted out until optIn() is called. Default false. */
  optOutByDefault?: boolean
  /** Treat Do Not Track or Global Privacy Control as opted out. Default false. */
  respectDoNotTrack?: boolean
  /**
   * 'localStorage' (default) keeps the anonymous id and offline buffer in
   * localStorage and the session in sessionStorage. 'memory' writes nothing to
   * Web Storage: no anonymous id, no offline buffer, one session per page load.
   */
  persistence?: 'localStorage' | 'memory'
  trackSessionReplay?: boolean
  /** Fraction (0..1) of sampled-in sessions that also record replay. Default 1. */
  replaySampleRate?: number
  /**
   * 'always' (default) streams replay. 'on-error' keeps the last ~60 s in memory
   * and starts uploading when an error event is captured.
   */
  replayMode?: 'always' | 'on-error'
  /** Stop recording replay this long after it started in the session. Default 3,600,000 (1 h). */
  replayMaxDurationMs?: number
  /** Override the replay ingest endpoint (defaults to endpoint with /rum/replay/ingest) */
  replayEndpoint?: string
  /**
   * Keep query strings + hash on captured URLs (page_url + resource URLs).
   * Default false → they are stripped, since query params often carry tokens/PII.
   */
  captureQueryParams?: boolean
  /**
   * Drop the visible text of clicked elements from interaction events (keeps only
   * tag/id/classes). Default false. Enable if button/link text may contain PII.
   */
  maskInteractionText?: boolean
  /**
   * Track long tasks (>50ms) and Long Animation Frames (LoAF) via
   * PerformanceObserver. Default true — lightweight and low-volume.
   */
  trackLongTasks?: boolean
  /**
   * gzip the request body via CompressionStream and set Content-Encoding: gzip.
   * Default false. Applies to event batches and replay chunks. ONLY enable if
   * your ingest endpoint decodes gzip. The unload/beacon path is always sent
   * uncompressed.
   */
  compress?: boolean
  /**
   * Mutate or drop events before they are queued. Return the (possibly mutated)
   * event to keep it, or null to drop it. Thrown errors are swallowed so a buggy
   * hook never breaks collection.
   */
  beforeSend?: (event: RumEvent) => RumEvent | null
  /**
   * Replay privacy level (default 'mask'). Controls rrweb masking:
   * - 'mask': mask all inputs + all text + block media (private by default).
   * - 'mask-user-input': mask all inputs only, leave text visible.
   * - 'allow': no masking.
   */
  replayPrivacy?: 'mask' | 'mask-user-input' | 'allow'
  /** Extra CSS selector for text/elements to mask in replay (merged with [data-pii]). */
  replayMaskSelector?: string
  /** Extra CSS selector for elements to block (not record) in replay. */
  replayBlockSelector?: string
  /** Extra CSS selector for text to leave un-masked in replay (overrides masking). */
  replayUnmaskSelector?: string
  /**
   * Scrub or drop replay events client-side before they are buffered. Return the
   * (possibly mutated) event to keep it, or null to drop it. Analogous to
   * Sentry's beforeAddRecordingEvent. Thrown errors are swallowed.
   */
  replayBeforeAddEvent?: (event: unknown) => unknown | null
}

export interface RumMeta {
  app_name: string
  app_version: string
  environment: string
  session_id: string
  user_id: string
  page_url: string
  page_path: string
  view_name: string
  referrer: string
  browser_name: string
  browser_version: string
  os_name: string
  os_version: string
  device_type: string
  screen_width: number
  screen_height: number
  anonymous_id: string
  utm_source: string
  utm_medium: string
  utm_campaign: string
  utm_term: string
  utm_content: string
  timezone: string
  language: string
  viewport_width: number
  viewport_height: number
  sdk_version: string
}

export interface RumEvent {
  event_type: string
  event_name?: string
  timestamp?: number
  vital_name?: string
  vital_value?: number
  vital_rating?: string
  error_message?: string
  error_stack?: string
  error_type?: string
  interaction_target?: string
  interaction_type?: string
  duration_ms?: number
  trace_id?: string
  span_id?: string
  attributes?: string
}

export interface RumPayload {
  meta: RumMeta
  events: RumEvent[]
}
