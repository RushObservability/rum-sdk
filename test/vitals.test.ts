import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RumEvent } from '../src/types'

let events: RumEvent[]
let core: typeof import('../src/core')
let vitals: typeof import('../src/vitals')

beforeEach(async () => {
  events = []
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  vi.resetModules()
  core = await import('../src/core')
  vitals = await import('../src/vitals')
  core.configure({ endpoint: '/rum/ingest', app: { name: 'v' }, beforeSend: (e) => (events.push(e), e) })
})

afterEach(() => {
  core.destroy()
  vi.unstubAllGlobals()
})

describe('web vitals attribution', () => {
  it('sends LCP element, url and phases as scalars', () => {
    vitals.sendLCP({
      value: 2100, rating: 'needs-improvement',
      attribution: {
        element: 'main > img', url: 'https://cdn.test/hero.jpg', timeToFirstByte: 300,
        resourceLoadDelay: 100, resourceLoadDuration: 900, elementRenderDelay: 800,
        lcpEntry: {} as any, navigationEntry: {} as any,
      },
    } as any)
    expect(events[0]).toMatchObject({ event_type: 'web_vital', vital_name: 'LCP', vital_value: 2100 })
    expect(JSON.parse(events[0].attributes!)).toEqual({
      element: 'main > img', url: 'https://cdn.test/hero.jpg', time_to_first_byte: 300,
      resource_load_delay: 100, resource_load_duration: 900, element_render_delay: 800,
    })
  })

  it('sends INP target, interaction type and phases, dropping missing fields', () => {
    vitals.sendINP({
      value: 350, rating: 'poor',
      attribution: { interactionTarget: 'button#buy', interactionType: 'pointer', inputDelay: 20,
        processingDuration: 250, presentationDelay: 80, processedEventEntries: [] },
    } as any)
    expect(JSON.parse(events[0].attributes!)).toEqual({
      target: 'button#buy', interaction_type: 'pointer', input_delay: 20,
      processing_duration: 250, presentation_delay: 80,
    })
  })
})
