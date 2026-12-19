# @rushobservability/rum-sdk

Real User Monitoring (RUM) browser SDK for [Rush Observability](https://github.com/RushObservability). Lightweight, dependency-light, and framework-agnostic — it captures Web Vitals (with LCP/INP attribution), JS errors, page views and page leaves, clicks, fetch/XHR timing, optional console and heatmap events, and optional session replay, then ships them to your Rush ingest endpoint.

## Install

```bash
npm install @rushobservability/rum-sdk
```

## Usage

```ts
import RushRUM from '@rushobservability/rum-sdk'

RushRUM.init({
  endpoint: 'https://your-rush-host/api/v1/rum/ingest',
  app: { name: 'my-web-app', version: '1.4.2' },
  environment: 'production',
  apiKey: 'rum_...',        // browser-safe RUM key, sent as ?api_key=

  // What to collect (defaults shown)
  trackWebVitals: true,     // LCP, INP, CLS, FCP, TTFB (via web-vitals)
  trackErrors: true,        // uncaught errors + unhandled rejections
  trackPageViews: true,     // SPA-aware page views + page leaves
  trackLongTasks: true,     // long tasks + Long Animation Frames (LoAF)
  trackInteractions: false, // clicks + frustration signals
  trackHeatmaps: false,     // click position on any element
  trackResources: false,    // fetch/XHR timing
  trackConsole: false,      // true = console.warn + console.error
  trackSessionReplay: false,// DOM session replay (via rrweb)

  // Optional
  sampleRate: 1.0,                       // 0..1
  user: () => ({ id: currentUserId }),   // attach a user id
  propagateTraces: { origins: [/^https:\/\/api\.example\.com/] },

  // Replay (default privacy 'mask' — masks ALL text + inputs, blocks media)
  replayPrivacy: 'mask',
  replaySampleRate: 1.0,
  replayMode: 'always',     // or 'on-error'

  // Mutate/drop events before they're queued (return null to drop)
  beforeSend: (event) => event,
})

// Custom events
RushRUM.trackEvent('checkout_completed', { plan: 'pro', amount: 49 })

// Dynamically set/override the current user (overrides config.user).
// Extra keys are traits, sent once as an `identify` event.
RushRUM.setUser({ id: 'user-123', plan: 'pro' })
RushRUM.setUser(null) // clear

// Report a handled error
try { checkout() } catch (err) { RushRUM.captureException(err, { step: 'payment' }) }

// Consent
RushRUM.optOut()
RushRUM.optIn()
RushRUM.hasOptedOut()

// Attributes merged into every event's `attributes` (event keys win)
RushRUM.setGlobalAttributes({ tenant: 'acme', release: 'canary' })
RushRUM.clearGlobalAttributes()

// Flush the queue manually (e.g. before a hard navigation)
RushRUM.flush()

// Stop collecting + detach handlers/timers (tests, SPA hot-reload)
RushRUM.destroy()
```

### Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| `endpoint` | `string` | — (required) | Rush RUM ingest URL |
| `app` | `{ name, version? }` | — (required) | Application identity |
| `environment` | `string` | — | e.g. `production`, `staging` |
| `sampleRate` | `number` | `1.0` | Fraction of sessions to record (0–1) |
| `user` | `() => { id? } \| null` | — | Resolver for the current user id |
| `trackWebVitals` | `boolean` | `true` | Core Web Vitals |
| `trackErrors` | `boolean` | `true` | Uncaught errors + promise rejections |
| `trackPageViews` | `boolean` | `true` | SPA-aware page views |
| `trackLongTasks` | `boolean` | `true` | Long tasks (>50ms) + Long Animation Frames (LoAF), via `PerformanceObserver` |
| `trackInteractions` | `boolean` | `false` | Click events (buttons, links, `role="button"`) + frustration signals (rage/dead/error clicks). Input, change and submit events are not captured |
| `trackHeatmaps` | `boolean` | `false` | A `heatmap` event for every click on any element, with position attributes |
| `trackResources` | `boolean` | `false` | `resource` events for fetch/XHR calls (method, status, path, duration). `PerformanceResourceTiming` entries (scripts, images, CSS) are not collected |
| `trackConsole` | `boolean \| ('log'\|'info'\|'warn'\|'error')[]` | `false` | `console` events; `true` means `['warn', 'error']`. Max 20 per 10 s, messages truncated to 1,000 chars |
| `trackSessionReplay` | `boolean` | `false` | DOM session replay (rrweb, npm build only) |
| `propagateTraces` | `{ origins: RegExp[] }` | — | For matching fetch/XHR URLs add `traceparent` (an existing one is never overwritten) and `baggage: session.id=<id>` (appended to an existing `baggage`). Works without `trackResources`. Cross-origin APIs must list `traceparent` and `baggage` in `Access-Control-Allow-Headers` |
| `networkCapture` | `{ headers?, bodies? }` | off | Add request/response headers and/or bodies to `resource` events (needs `trackResources`). Headers `authorization`, `cookie`, `set-cookie`, `proxy-authorization` and any name containing `token`, `secret` or `key` become `[REDACTED]`. Bodies: string request bodies and text/JSON responses only, JSON keys matching `/pass\|secret\|token\|card\|ssn/i` redacted, truncated to 10 KB |
| `captureExtensionErrors` | `boolean` | `false` | Keep errors whose stack frames all come from `chrome-extension://`, `moz-extension://` or `safari(-web)-extension://` |
| `apiKey` | `string` | — | Browser-safe RUM key, appended as `?api_key=` to the ingest, replay and remote-config URLs |
| `remoteConfig` | `boolean` | `false` | Before starting, fetch `GET {endpoint origin}/api/v1/rum/config/{app.name}` once per session (cached in sessionStorage, 1.5 s timeout, failures ignored). `enabled: false` keeps the SDK off; non-null `sample_rate`, `replay_enabled`, `replay_sample_rate`, `replay_mode`, `replay_privacy` override the local options |
| `optOutByDefault` | `boolean` | `false` | Start opted out until `optIn()` |
| `respectDoNotTrack` | `boolean` | `false` | Treat Do Not Track or Global Privacy Control as opted out (an explicit `optIn()` still wins) |
| `persistence` | `'localStorage' \| 'memory'` | `'localStorage'` | `'memory'` writes nothing to Web Storage: no anonymous id, no offline buffer, no stored opt-out choice, and the session lives only for the page load |
| `replayEndpoint` | `string` | `endpoint` with `/rum/ingest` → `/rum/replay/ingest` | Override the replay ingest URL |
| `replaySampleRate` | `number` | `1.0` | Fraction of sessions already sampled in by `sampleRate` that also record replay (decided once per session) |
| `replayMode` | `'always' \| 'on-error'` | `'always'` | `'on-error'` keeps the last 60–120 s in memory and starts uploading when an `error` event is captured |
| `replayMaxDurationMs` | `number` | `3600000` | Stop recording this long after replay first started in the session |
| `captureQueryParams` | `boolean` | `false` | Keep query strings + hash on captured URLs. Off by default — query params often carry tokens/PII. Also makes query-only navigations count as page views |
| `maskInteractionText` | `boolean` | `false` | Drop clicked-element text from interaction events (keep only tag/id/classes) |
| `compress` | `boolean` | `false` | gzip event batches and replay chunks (`Content-Encoding: gzip`) via `CompressionStream`. **Only enable if your ingest endpoint decodes gzip** (older Rush backends do not). The unload/beacon path is always uncompressed |
| `beforeSend` | `(event) => RumEvent \| null` | — | Mutate or drop each event before it's queued (return `null` to drop). A throwing hook never breaks collection |
| `replayPrivacy` | `'mask' \| 'mask-user-input' \| 'allow'` | `'mask'` | Replay masking level (see below) |
| `replayMaskSelector` | `string` | — | Extra CSS selector for text/elements to mask in replay (merged with `[data-pii]`) |
| `replayBlockSelector` | `string` | — | Extra CSS selector for elements to block (not record) in replay |
| `replayUnmaskSelector` | `string` | — | Extra CSS selector for text to leave un-masked in replay (only applies when text masking is on) |
| `replayBeforeAddEvent` | `(event) => unknown \| null` | — | Scrub or drop replay events before buffering (return `null` to drop) |

### Methods

| Method | Description |
|---|---|
| `RushRUM.init(config)` | Initialize and start collection (SSR-safe no-op; ignores duplicate calls) |
| `RushRUM.trackEvent(name, attributes?)` | Send a custom event |
| `RushRUM.setUser(user \| null)` | Dynamically set/override the user id (overrides `config.user`); `null` clears. Other keys are traits: each call with traits sends one `identify` event (string/number/boolean values, first 20 keys) |
| `RushRUM.captureException(error, attributes?)` | Report a handled error (`attributes` = `{ handled: true, ...attributes }`) |
| `RushRUM.optOut()` / `RushRUM.optIn()` | Stop / resume capture. Opting out drops queued events, stops replay and deletes the anonymous id; the choice is stored in localStorage unless `persistence: 'memory'` |
| `RushRUM.hasOptedOut()` | Current consent state |
| `RushRUM.setGlobalAttributes(attrs)` | Merge attributes into every subsequent event's `attributes` (event-specific keys win) |
| `RushRUM.clearGlobalAttributes()` | Clear all global attributes |
| `RushRUM.flush()` | Force-flush the queue |
| `RushRUM.destroy()` | Stop collection; detach all observers/timers/listeners |

### Replay privacy

**As of 0.2.0, session replay is private by default** — a behavior change from 0.1.x, which masked inputs but recorded all visible text. The `replayPrivacy` level maps to rrweb options:

| Level | Inputs | Text | Media |
|---|---|---|---|
| `'mask'` (default) | masked | **all text masked** | `img,video,audio,picture,source,canvas` blocked |
| `'mask-user-input'` | masked | visible | recorded |
| `'allow'` | recorded | visible | recorded |

`[data-pii]` is **always** masked regardless of level. `replayMaskSelector` / `replayBlockSelector` add more, and `replayUnmaskSelector` carves out exceptions when text masking is on.

### Events

Every batch is `{ meta, events[] }`. `meta` carries app, session, user, page, browser and device fields plus `anonymous_id` (localStorage `rush_rum_aid`), the session's landing-page `utm_source`/`utm_medium`/`utm_campaign`/`utm_term`/`utm_content`, `timezone`, `language`, `viewport_width`, `viewport_height` and `sdk_version`. Events queued before an SPA navigation are sent with the page they happened on.

| `event_type` | When | Notable fields |
|---|---|---|
| `pageview` | first load (`hard`) and path changes via pushState/replaceState/popstate (`soft`) | `attributes: {pageview_id, navigation_type}`; `duration_ms` = load time for the hard view, 0 for soft views |
| `pageleave` | leaving a view (SPA navigation or `pagehide`) | `duration_ms` = visible time; `attributes: {pageview_id, max_scroll_pct}` |
| `resource` | fetch/XHR (`trackResources`) | `event_name` = URL; `attributes: {method, status, url_path}` (+ `networkCapture` fields); network errors have `error_type: "NetworkError"`, `status: 0` |
| `interaction` | click on a button/link (`trackInteractions`) | `attributes: {selector, x_pct, y_px, vw, fixed}` |
| `heatmap` | click on any element (`trackHeatmaps`) | same `attributes` as `interaction` |
| `frustration` | rage/dead/error click (`trackInteractions`) | `interaction_type` |
| `error` | uncaught errors, rejections, `captureException` | `error_type` = `error.name`; `error.cause` chain appended to `error_stack` as `Caused by:` blocks; `attributes: {handled}` |
| `console` | `trackConsole` | `event_name` = level, `error_message` = formatted args |
| `web_vital` | LCP, INP, CLS, FCP, TTFB | LCP `attributes: {element, url, time_to_first_byte, resource_load_delay, resource_load_duration, element_render_delay}`; INP `attributes: {target, interaction_type, input_delay, processing_duration, presentation_delay}` |
| `identify` | `setUser` with traits | `attributes` = traits |
| `long_task`, `loaf`, `custom` | as before | |

`y_px` is the page Y (`pageY`), or the viewport Y when the clicked element sits inside a `position: fixed` element (`fixed: true`). `x_pct` is `clientX / innerWidth` (4 decimals). Elements inside `[data-rush-no-capture]` produce no click, heatmap or frustration events.

Errors are rate limited per `error_type` (burst of 10, refilling 1 per second).

### Session replay

Replay records only sessions sampled in by `sampleRate`, then by `replaySampleRate`, and never while opted out. rrweb samples mouse moves (50 ms), scrolls (150 ms) and inputs (last value). Recording pauses after 5 minutes without user input and resumes with a new full snapshot, and stops `replayMaxDurationMs` after it first started in the session. Chunks are sent with the same retry/backoff as event batches (no offline buffer) and honor `compress`.

### Reliability

Event batches are sent through a hardened transport: failed sends (network error, HTTP 429/5xx) are retried up to 3× with exponential backoff + jitter. Batches that still fail — or any sent while `navigator.onLine === false` — are persisted to `localStorage` (versioned key, ~1 MB / 50-batch cap, oldest dropped on overflow; skipped with `persistence: 'memory'`) and drained oldest-first on the next `init()` and whenever the `online` event fires (not while opted out). The in-memory queue is capped at 1000 events (oldest dropped). The unload/beacon path uses `sendBeacon` (uncompressed, no retry). All of this is best-effort and never throws into your app.

### Frustration signals

When `trackInteractions` is enabled, the SDK emits `frustration` events:

- **rage_click** — more than 3 clicks on the same element within 1s.
- **dead_click** — a click on an interactive element that produces no DOM mutation, URL change, or scroll within 3s (conservative, to avoid false positives).
- **error_click** — a JS error fires within 1s of a click.

`sampleRate` is decided **once per session** and applied to every event, so sampled sessions are complete (no half-captured sessions).

`init()` is a no-op outside the browser (SSR-safe) and ignores duplicate calls. `RushRUM.destroy()` stops collection and detaches handlers/timers (useful for tests / SPA hot-reload).

## Build

```bash
npm install
npm run build        # tsup → dist/index.js (ESM) + dist/rush-rum.global.js (CDN IIFE)
npm run typecheck    # type-check only
npm test             # unit tests, then the bundle size budget
npm run test:browser # Playwright tests (Chromium)
```

`npm test` fails when `dist/index.js` exceeds 10,240 B or `dist/rush-rum.global.js` exceeds 14,336 B gzipped.

## License

[MIT](LICENSE)
