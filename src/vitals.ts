import { pushEvent } from './core'
import type { LCPMetricWithAttribution, INPMetricWithAttribution } from 'web-vitals/attribution'

type Metric = { value: number; rating: string }

function send(name: string, metric: Metric, attributes?: Record<string, unknown>): void {
  pushEvent({
    event_type: 'web_vital',
    vital_name: name,
    vital_value: metric.value,
    vital_rating: metric.rating,
    // JSON drops undefined, so only the scalar fields that exist are sent.
    attributes: attributes ? JSON.stringify(attributes) : undefined,
  })
}

export function sendLCP(m: LCPMetricWithAttribution): void {
  const a = m.attribution
  send('LCP', m, {
    element: a.element,
    url: a.url,
    time_to_first_byte: a.timeToFirstByte,
    resource_load_delay: a.resourceLoadDelay,
    resource_load_duration: a.resourceLoadDuration,
    element_render_delay: a.elementRenderDelay,
  })
}

export function sendINP(m: INPMetricWithAttribution): void {
  const a = m.attribution
  send('INP', m, {
    target: a.interactionTarget,
    interaction_type: a.interactionType,
    input_delay: a.inputDelay,
    processing_duration: a.processingDuration,
    presentation_delay: a.presentationDelay,
  })
}

export function initVitals(): void {
  // Dynamic import so the SDK works even if web-vitals isn't available.
  // LCP/INP use the attribution build; CLS stays unattributed because its
  // attribution holds DOM nodes that leak in SPAs. The per-metric module paths
  // share web-vitals' internals, so bundles carry no duplicate copy.
  Promise.all([
    import('web-vitals/attribution/onLCP.js'),
    import('web-vitals/attribution/onINP.js'),
    import('web-vitals/onCLS.js'),
    import('web-vitals/onFCP.js'),
    import('web-vitals/onTTFB.js'),
  ]).then(([{ onLCP }, { onINP }, { onCLS }, { onFCP }, { onTTFB }]) => {
    onLCP(sendLCP)
    onINP(sendINP)
    onCLS((m) => send('CLS', m))
    onFCP((m) => send('FCP', m))
    onTTFB((m) => send('TTFB', m))
  }).catch(() => {
    // web-vitals not available — skip
  })
}
