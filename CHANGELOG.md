# Changelog

## 0.4.0

Wire format v2. Every new field is optional; older Rush backends ignore what they do not know.

### Web analytics
- **Meta**: `anonymous_id` (persistent, localStorage `rush_rum_aid`), the session's landing-page `utm_source`/`utm_medium`/`utm_campaign`/`utm_term`/`utm_content`, `timezone`, `language`, `viewport_width`, `viewport_height`, `sdk_version`.
- **Page views** (**behavior change**): no `trace_id`/`span_id` any more (they never reached a backend). `attributes: {pageview_id, navigation_type: "hard"|"soft"}`; only the hard view reports `duration_ms` (the load time, now measured after `load`), soft views send 0. `pushState`/`replaceState` count only when the path (or path+query with `captureQueryParams`) changes. Events queued before a navigation are sent with the old page.
- **`pageleave`** events on SPA navigation and `pagehide`: visible time and `max_scroll_pct`.
- **`identify`**: `setUser({ id, ...traits })` sends the traits once per call.

### Errors, console, vitals
- **`captureException(error, attributes?)`**; errors carry `attributes: {handled}`, append `error.cause` chains as `Caused by:` blocks, are rate limited per `error_type` (10, refilling 1/s), and drop browser-extension noise unless `captureExtensionErrors`.
- **`trackConsole`** (`true` = warn + error): `console` events, max 20 per 10 s, 1,000 chars.
- **Web vitals attribution**: LCP element/url/phases and INP target/type/phases. CLS stays unattributed.

### Clicks and network
- Click `interaction` events add `{selector, x_pct, y_px, vw, fixed}`; **`trackHeatmaps`** emits a `heatmap` event for clicks on any element; `[data-rush-no-capture]` skips an element and its children.
- **Trace propagation no longer needs `trackResources`**, never overwrites an app's `traceparent`, and adds `baggage: session.id=<id>`. **Behavior change**: apps that set `propagateTraces` without `trackResources` now send trace headers, and every matching cross-origin API must list `baggage` (and `traceparent`) in `Access-Control-Allow-Headers`, or the browser's preflight blocks the request.
- `resource` events: `attributes: {method, status, url_path}`; XHR network errors now report `error_type: "NetworkError"` like fetch. Opt-in **`networkCapture`** adds redacted headers and bodies (10 KB cap).

### Replay
- **Replay honors `sampleRate`** (previously every session recorded) plus a new `replaySampleRate`.
- `replayMode: 'on-error'` (60 s ring buffer, upload starts on the first error), `replayMaxDurationMs` (default 1 h), a 5-minute idle pause, rrweb mousemove/scroll/input sampling.
- Chunks retry like event batches and honor `compress`.

### Consent, auth, config
- `optOut()`, `optIn()`, `hasOptedOut()`, `optOutByDefault`, `respectDoNotTrack` (DNT or GPC), `persistence: 'memory'`.
- `apiKey`: sent as `?api_key=` on ingest, replay and remote-config URLs.
- `remoteConfig`: per-app overrides from `GET /api/v1/rum/config/{app}`, once per session.

### Tooling
- `npm test` enforces a gzip budget: ESM ≤ 10,240 B, IIFE ≤ 14,336 B.
- README: `trackResources` covers fetch/XHR only and `trackInteractions` covers clicks only (the docs claimed resource timing and input events).

## 0.3.0

- Trace headers on `fetch(Request)` keep the request's own headers, body and method, and never mutate the caller's `Request`/`Headers`.
- SDK uploads (events, retries, offline drains, replay, the unload XHR) are marked internal, so they never produce `resource` events or trace headers.
- Replay full snapshots upload immediately; keepalive is used only within the browser's 64 KiB budget, falling back to an ordinary fetch.
- Playwright browser tests in CI.

## 0.2.0

### Reliability (P1)
- **Transport hardening**: event batches now retry on network error / HTTP 429 / 5xx up to 3× with exponential backoff + jitter, then fall back to an offline buffer persisted in `localStorage` (versioned key, ~1 MB / 50-batch cap, oldest dropped on overflow). Buffered batches drain oldest-first on `init()` and on the `online` event. The in-memory queue is capped at 1000 events (oldest dropped). Best-effort throughout — never throws into the host app.
- **Optional gzip compression** (`compress`, default off): when enabled and `CompressionStream` is available, the request body is gzipped with `Content-Encoding: gzip`. Off by default because the current Rush backend does not decode gzip; the unload/beacon path is always uncompressed.
- **`beforeSend` hook**: mutate or drop each event before it is queued (return `null` to drop). A throwing hook never breaks collection.
- **Dynamic user + global attributes**: `RushRUM.setUser()` overrides `config.user`; `RushRUM.setGlobalAttributes()` / `clearGlobalAttributes()` merge attributes into every event's `attributes` JSON (event-specific keys win).

### Replay privacy (P1) — **behavior change**
- **Session replay is now private by default.** `replayPrivacy` defaults to `'mask'`, which masks all inputs, masks all visible text, and blocks media (`img,video,audio,picture,source,canvas`). Previously (0.1.x) only inputs were masked and all text was recorded. Use `'mask-user-input'` or `'allow'` to loosen.
- New selectors: `replayMaskSelector`, `replayBlockSelector`, `replayUnmaskSelector` (merged with the always-on `[data-pii]` mask).
- New `replayBeforeAddEvent` hook to scrub/drop replay events before buffering.
- The recorder is now idempotent and fully torn down by `destroy()` (stops rrweb, clears the flush timer, removes listeners).

### Instrumentation (P2)
- **Long tasks + LoAF** (`trackLongTasks`, default **on**): `PerformanceObserver` emits `long_task` events and, where supported, `loaf` (Long Animation Frame) events.
- **Frustration signals** (with `trackInteractions`): emits `frustration` events for `rage_click` (>3 clicks on one element within 1s), `dead_click` (no DOM/URL/scroll change within 3s), and `error_click` (a JS error within 1s of a click).

### Packaging (P3)
- **tsup dual build**: minified ESM (`dist/index.js`, rrweb/web-vitals external) + a `<script>`/CDN IIFE (`dist/rush-rum.global.js`, global `RushRUM`); `unpkg`/`jsdelivr` point at the IIFE; `sideEffects: false`.
- **`rrweb` is now an `optionalDependency`** (web-vitals stays a dependency). Vitest suite + CI; the publish workflow is gated on `typecheck` + `test`.
- **Lean CDN core**: the IIFE is built from a replay-less entry, so rrweb (~200KB) is **not** in the CDN bundle. Session replay over a `<script>` drop-in is unsupported — use the npm/ESM package for replay.

### Fixes
- **OS detection**: iPhone/iPad now report `iOS` and Android reports `Android` (previously `macOS`/`Linux`, because those substrings appear in the mobile UA strings and were matched first).

### Notes
- Wire format is unchanged and backward-compatible: only new optional config, new methods, and new `event_type` values (`long_task`, `loaf`, `frustration`) carried in existing fields. `RumEvent.timestamp` remains a numeric (ns) value.
- `destroy()` now tears down every new observer, timer, and listener.
