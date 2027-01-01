import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

import App, { resolveRoutePath } from './App'
import { filterEntriesByService, filterIncidents, mergeTimelineEntries } from './components/IncidentTimeline'
import { HeroStatus } from './components/HeroStatus'
import { ServiceGroupList } from './components/ServiceGroupList'
import {
  DEFAULT_PUBLIC_FETCH_TIMEOUT_MS,
  EMPTY_STATUS_SNAPSHOT,
  fetchPublicSnapshot,
  formatDuration,
  getSnapshotFreshness,
  getStatusSnapshot,
  mergeSummaryIntoSnapshot,
  PUBLIC_REFRESH_INTERVAL_MS,
} from './lib/api'
import { formatHistoryDate, formatShortDate, formatTimestamp } from './lib/format'
import { scheduleUtcDayChange } from './lib/utc-day'
import { HomePage } from './routes/HomePage'
import { IncidentsPage } from './routes/IncidentsPage'
import { ServiceDetailPage } from './routes/ServiceDetailPage'

afterEach(() => vi.useRealTimers())

describe('App', () => {
  it('keeps public polling at a free-tier-safe interval', () => {
    expect(PUBLIC_REFRESH_INTERVAL_MS).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('renders the simplified public status layout', () => {
    const html = renderToStaticMarkup(<App />)

    expect(html).toContain('Checking current status')
    expect(html).toContain('Uptime over the last 90 days')
    expect(html).toContain('No services reported yet')
  })

  it('renders the status page without the incident timeline', () => {
    const html = renderToStaticMarkup(<HomePage snapshot={EMPTY_STATUS_SNAPSHOT} />)

    expect(html).toContain('Uptime over the last 90 days')
    expect(html).toContain('No services configured yet.')
    expect(html).not.toContain('Incident log')
    expect(html).not.toContain('Recent incidents')
  })

  it('shows freshness age, stale duration, and a refresh action', () => {
    const html = renderToStaticMarkup(
      <HomePage
        now={Date.parse('2026-04-25T08:10:00.000Z')}
        onRetry={() => undefined}
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          summary: {
            ...EMPTY_STATUS_SNAPSHOT.summary,
            checkedAt: '2026-04-25T08:01:00.000Z',
            staleAfterMinutes: 5,
          },
        }}
      />
    )

    expect(html).toContain('Last updated')
    expect(html).toContain('Data is stale by 4 min')
    expect(html).toContain('Refresh status')
  })

  it('shows a refresh action when snapshot loading fails', () => {
    const html = renderToStaticMarkup(
      <HomePage loadState="error" onRetry={() => undefined} snapshot={EMPTY_STATUS_SNAPSHOT} />
    )

    expect(html).toContain('Live status unavailable')
    expect(html).toContain('Refresh status')
  })

  it('renders safe regional health evidence for a service', () => {
    const html = renderToStaticMarkup(
      <HomePage
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          services: [
            {
              id: 'api',
              name: 'API',
              group: 'Core',
              status: 'operational',
              uptimePercentage: 99.5,
              latencyMs: 38,
              history: ['up'],
              historyDays: [new Date().toISOString().slice(0, 10)],
              notes: 'Last checked now',
              locations: [
                { label: 'iad', uptimePercentage: 100, history: ['up'], latencyMs: 28 },
                { label: 'fra', uptimePercentage: 99, history: ['degraded'], latencyMs: 48 },
              ],
            },
          ],
        }}
      />
    )

    expect(html).toContain('Regional checks today (UTC)')
    expect(html).toContain('role="group"')
    expect(html).toContain('aria-label="API Regional checks today (UTC)"')
    expect(html).toContain('Regional colors summarize checks for the labeled UTC day; uptime covers the displayed history.')
    expect(html).toContain('iad')
    expect(html).toContain('fra')
    expect(html).toContain('100.00%')
    expect(html).toContain('99.00%')
    expect(html).toContain('service-location--up')
    expect(html).toContain('service-location--degraded')
    expect(html).toContain('38 ms median')
    expect(html).toContain('48 ms')
  })

  it('labels retained regional history with its UTC date and current-day history as today', () => {
    const today = new Date().toISOString().slice(0, 10)
    const previousDay = new Date(Date.parse(`${today}T00:00:00.000Z`) - 24 * 60 * 60_000)
      .toISOString()
      .slice(0, 10)
    const previousDayLabel = new Intl.DateTimeFormat('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(`${previousDay}T12:00:00Z`))
    const html = renderToStaticMarkup(
      <HomePage
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          services: [
            {
              id: 'api-yesterday',
              name: 'API yesterday',
              group: null,
              status: 'unknown',
              uptimePercentage: null,
              latencyMs: null,
              history: ['unknown'],
              historyDays: [previousDay],
              locations: [{ label: 'iad', uptimePercentage: 100, history: ['up'], latencyMs: 28 }],
              notes: '',
            },
            {
              id: 'api-today',
              name: 'API today',
              group: null,
              status: 'unknown',
              uptimePercentage: null,
              latencyMs: null,
              history: ['unknown'],
              historyDays: [today],
              locations: [{ label: 'iad', uptimePercentage: 100, history: ['up'], latencyMs: 28 }],
              notes: '',
            },
          ],
        }}
      />
    )

    expect(html).toContain(`Regional checks ${previousDayLabel} (UTC)`)
    expect(html).toContain('Regional checks today (UTC)')
    expect(html).toContain(`aria-label="API yesterday Regional checks ${previousDayLabel} (UTC)"`)
    expect(html).toContain('aria-label="API today Regional checks today (UTC)"')
  })

  it('updates the regional UTC day at midnight and clears its next one-shot timer', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-25T23:59:59.000Z'))
    const changedDays: string[] = []
    const cleanup = scheduleUtcDayChange((day) => changedDays.push(day))

    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(999)
    expect(changedDays).toEqual([])
    vi.advanceTimersByTime(1)
    expect(changedDays).toEqual(['2026-04-26'])
    expect(vi.getTimerCount()).toBe(1)

    cleanup()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('renders generated incident state as open until it resolves', () => {
    const html = renderToStaticMarkup(
      <IncidentsPage
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          incidents: [
            {
              id: 'incident-1',
              title: 'API incident',
              status: 'open',
              impact: 'minor',
              startedAt: '2026-04-25T08:00:00.000Z',
              summary: 'API is experiencing an issue.',
              services: ['api'],
            },
          ],
        }}
      />
    )

    expect(html).toContain('open')
    expect(html).toContain('timeline-tag--open')
  })

  it('renders the incidents route as the dedicated history view', () => {
    const html = renderToStaticMarkup(<IncidentsPage snapshot={EMPTY_STATUS_SNAPSHOT} />)

    expect(html).toContain('Incidents &amp; Maintenance')
    expect(html).toContain('Full incident history')
    expect(html).toContain('aria-label="Filter incidents by status"')
    expect(html).toContain('aria-label="Filter incidents by impact"')
    expect(html).toContain('All statuses')
    expect(html).toContain('All impacts')
  })

  it('filters incidents by status, impact, and service', () => {
    const incidents = [
      {
        id: 'inc-1',
        title: 'API outage',
        status: 'open' as const,
        impact: 'major' as const,
        startedAt: '2026-04-25T08:00:00.000Z',
        summary: 'API is down.',
        services: ['api'],
      },
      {
        id: 'inc-2',
        title: 'Worker delay',
        status: 'resolved' as const,
        impact: 'minor' as const,
        startedAt: '2026-04-24T08:00:00.000Z',
        resolvedAt: '2026-04-24T08:10:00.000Z',
        summary: 'Worker recovered.',
        services: ['worker'],
      },
    ]

    expect(filterIncidents(incidents, { status: 'open' }).map((i) => i.id)).toEqual(['inc-1'])
    expect(filterIncidents(incidents, { impact: 'minor' }).map((i) => i.id)).toEqual(['inc-2'])
    expect(
      filterIncidents(incidents, { service: 'api', status: 'open', impact: 'major' }).map((i) => i.id)
    ).toEqual(['inc-1'])
    expect(filterIncidents(incidents, { service: 'api', status: 'resolved' })).toEqual([])
  })

  it('maps supported and unsupported paths into app routes', () => {
    expect(resolveRoutePath('/')).toBe('/')
    expect(resolveRoutePath('/incidents')).toBe('/incidents')
    expect(resolveRoutePath('/services/api')).toBe('/services/api')
    expect(resolveRoutePath('/something-else')).toBe('/')
  })

  it('filters timeline entries by selected service id', () => {
    const incidents = [
      {
        id: 'incident-1',
        title: 'Alert delivery delays',
        status: 'monitoring' as const,
        impact: 'minor' as const,
        startedAt: '2026-04-18T14:05:00.000Z',
        summary: 'Delivery times are elevated.',
        services: ['alerts-pipeline'],
      },
      {
        id: 'incident-2',
        title: 'API outage',
        status: 'resolved' as const,
        impact: 'major' as const,
        startedAt: '2026-04-17T08:12:00.000Z',
        summary: 'The API has recovered.',
        services: ['edge-api'],
      },
    ]

    expect(filterEntriesByService(incidents, 'alerts-pipeline')).toHaveLength(1)
    expect(filterEntriesByService(incidents, 'edge-api')).toHaveLength(1)
    expect(filterEntriesByService(incidents, 'all')).toHaveLength(incidents.length)

    const globalMaintenances = [
      {
        id: 'm-global',
        title: 'Global maintenance',
        body: 'Applies to all services.',
        start: '2026-04-20T08:00:00.000Z',
        status: 'scheduled' as const,
        services: [],
      },
      {
        id: 'm-other',
        title: 'Other maintenance',
        body: 'Applies to another service.',
        start: '2026-04-20T09:00:00.000Z',
        status: 'scheduled' as const,
        services: ['edge-api'],
      },
    ]

    expect(filterEntriesByService(globalMaintenances, 'alerts-pipeline')).toHaveLength(1)
    expect(filterEntriesByService(globalMaintenances, 'alerts-pipeline')[0]?.id).toBe('m-global')
  })

  it('merges incidents and maintenance into one chronological timeline view', () => {
    const entries = mergeTimelineEntries(
      [
        {
          id: 'incident-1',
          title: 'API outage',
          status: 'investigating',
          impact: 'major',
          startedAt: '2026-04-20T08:10:00.000Z',
          summary: 'API is unavailable.',
          services: ['api'],
        },
      ],
      [
        {
          id: 'maintenance-1',
          title: 'Redis upgrade',
          body: 'Short maintenance window.',
          start: '2026-04-21T09:00:00.000Z',
          end: '2026-04-21T10:00:00.000Z',
          status: 'scheduled',
          services: ['redis'],
        },
        {
          id: 'maintenance-2',
          title: 'Completed index rebuild',
          body: 'Finished successfully.',
          start: '2026-04-19T09:00:00.000Z',
          end: '2026-04-19T10:00:00.000Z',
          status: 'completed',
          services: ['api'],
        },
      ]
    )

    expect(entries.map((entry) => entry.id)).toEqual([
      'maintenance-1',
      'incident-1',
      'maintenance-2',
    ])
  })

  it('hydrates the initial snapshot summary while keeping the rest of the snapshot intact', () => {
    const snapshot = EMPTY_STATUS_SNAPSHOT
    const next = mergeSummaryIntoSnapshot(snapshot, {
      status: 'degraded',
      checkedAt: '2026-04-19T08:15:00.000Z',
      upCount: 4,
      downCount: 1,
      totalCount: 5,
    })

    expect(next.summary.status).toBe('degraded')
    expect(next.summary.downCount).toBe(1)
    expect(next.services).toBe(snapshot.services)
    expect(next.incidents).toBe(snapshot.incidents)
  })

  it('hydrates the full snapshot from the canonical public API payload', async () => {
    const fetcher = (async (url: string) => {
      const payloads = {
        '/api/public/snapshot': {
          product: {
            name: 'Acme Status',
            description: 'System health and incident reporting',
          },
          summary: {
            status: 'degraded',
            checkedAt: '2026-04-19T08:15:00.000Z',
            upCount: 1,
            downCount: 1,
            totalCount: 2,
          },
          services: [
            {
              id: 'api',
              name: 'API',
              status: 'outage',
              uptimePercentage: 0,
              latencyMs: 0,
              history: ['down'],
              notes: 'Last checked 2026-04-19T08:15:00.000Z',
            },
          ],
          incidents: [
            {
              id: 'incident-1',
              title: 'API outage',
              status: 'investigating',
              impact: 'major',
              startedAt: '2026-04-19T08:10:00.000Z',
              summary: 'API is unavailable.',
              services: ['api'],
            },
          ],
          maintenance: [
            {
              id: 'maintenance-1',
              title: 'Redis upgrade',
              body: 'Short maintenance window.',
              start: '2026-04-19T09:00:00.000Z',
              end: '2026-04-19T10:00:00.000Z',
              status: 'scheduled',
              services: ['api'],
            },
          ],
        },
      } as const

      return new Response(JSON.stringify(payloads[url as keyof typeof payloads]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const snapshot = await getStatusSnapshot(fetcher)

    expect(snapshot.product).toEqual({
      name: 'Acme Status',
      description: 'System health and incident reporting',
    })
    expect(snapshot.summary.status).toBe('degraded')
    expect(snapshot.services).toEqual([
      expect.objectContaining({ id: 'api', name: 'API', status: 'outage' }),
    ])
    expect(snapshot.incidents).toEqual([
      expect.objectContaining({ id: 'incident-1', title: 'API outage' }),
    ])
    expect(snapshot.maintenance).toEqual([
      expect.objectContaining({ id: 'maintenance-1', title: 'Redis upgrade', status: 'scheduled' }),
    ])
  })

  it('keeps API failures distinct from an empty snapshot', async () => {
    const fetcher = (async () => new Response(null, { status: 503 })) as typeof fetch

    await expect(getStatusSnapshot(fetcher)).rejects.toThrow('Status snapshot unavailable')
  })

  it('renders the live-data unavailable state', () => {
    const html = renderToStaticMarkup(<HomePage snapshot={EMPTY_STATUS_SNAPSHOT} loadState="error" />)

    expect(html).toContain('Live status unavailable')
    expect(html).toContain('Retrying automatically')
  })

  it('keeps a bounded default timeout for public API requests', () => {
    expect(DEFAULT_PUBLIC_FETCH_TIMEOUT_MS).toBe(10_000)
  })

  it('aborts hanging public API requests after the timeout instead of waiting forever', async () => {
    let capturedInit: RequestInit | undefined
    const hangingFetcher = (async (_input: unknown, init?: RequestInit) => {
      capturedInit = init

      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        )
      })
    }) as unknown as typeof fetch

    await expect(fetchPublicSnapshot(hangingFetcher, 10)).resolves.toBeNull()
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal)
    expect(capturedInit?.signal?.aborted).toBe(true)
  })

  it('renders a fallback last-updated label for an invalid checked-at timestamp', () => {
    const html = renderToStaticMarkup(
      <HeroStatus
        product={{ name: 'Acme', description: 'System health' }}
        summary={{ ...EMPTY_STATUS_SNAPSHOT.summary, checkedAt: 'not-a-timestamp' }}
      />
    )

    expect(html).toContain('Last updated an unknown time')
  })

  it('does not report operational when an operational snapshot is stale', () => {
    const html = renderToStaticMarkup(
      <HeroStatus
        now={Date.parse('2026-04-25T08:10:00.000Z')}
        product={{ name: 'Acme', description: 'System health' }}
        summary={{
          ...EMPTY_STATUS_SNAPSHOT.summary,
          status: 'operational',
          checkedAt: '2026-04-25T08:01:00.000Z',
          upCount: 3,
          totalCount: 3,
          staleAfterMinutes: 5,
        }}
      />
    )

    expect(html).toContain('<h1>Status data is stale</h1>')
    expect(html).toContain('Awaiting fresh check results')
    expect(html).not.toContain('All systems operational')
    expect(html).not.toContain('hero-status__signal--operational')
    expect(html).not.toContain('3/3 services healthy')
  })

  it('keeps a fresh operational snapshot green', () => {
    const html = renderToStaticMarkup(
      <HeroStatus
        now={Date.parse('2026-04-25T08:02:00.000Z')}
        product={{ name: 'Acme', description: 'System health' }}
        summary={{
          ...EMPTY_STATUS_SNAPSHOT.summary,
          status: 'operational',
          checkedAt: '2026-04-25T08:01:00.000Z',
          upCount: 3,
          totalCount: 3,
          staleAfterMinutes: 5,
        }}
      />
    )

    expect(html).toContain('<h1>All systems operational</h1>')
    expect(html).toContain('hero-status__signal--operational')
    expect(html).toContain('3/3 services healthy')
  })

  it('keeps the error presentation when snapshot retrieval fails', () => {
    const html = renderToStaticMarkup(
      <HeroStatus
        loadState="error"
        product={{ name: 'Acme', description: 'System health' }}
        summary={{
          ...EMPTY_STATUS_SNAPSHOT.summary,
          status: 'operational',
          checkedAt: '2026-04-25T08:01:00.000Z',
          upCount: 3,
          totalCount: 3,
          staleAfterMinutes: 5,
        }}
      />
    )

    expect(html).toContain('<h1>Live status unavailable</h1>')
    expect(html).toContain('hero-status__signal--unknown')
    expect(html).toContain('The latest check results could not be retrieved.')
    expect(html).toContain('Retrying automatically')
    expect(html).not.toContain('hero-status__signal--operational')
  })

  it('returns a readable fallback for an unknown duration', () => {
    expect(formatDuration(Number.NaN)).toBe('unknown duration')
  })

  it('treats an invalid checked-at timestamp as not yet fresh data', () => {
    const freshness = getSnapshotFreshness(
      'not-a-timestamp',
      Date.parse('2026-04-25T08:10:00.000Z')
    )

    expect(freshness.state).toBe('waiting')
    expect(freshness.ageMs).toBeNull()
  })

  it('formats timestamps, history dates, and short dates with safe fallbacks', () => {
    expect(formatTimestamp('not-a-timestamp')).toBe('an unknown time')
    expect(formatTimestamp('2026-04-25T08:05:00.000Z')).toMatch(/25 Apr/)
    expect(formatHistoryDate('2026-04-25')).toBe('Saturday, 25 April 2026')
    expect(formatHistoryDate('invalid')).toBe('Unknown date')
    expect(formatShortDate('2026-04-25')).toBe('25 Apr')
    expect(formatShortDate(undefined)).toBe('Unknown date')
  })

  it('renders interactive day inspection buttons in the uptime strip', () => {
    const html = renderToStaticMarkup(
      <ServiceGroupList
        services={[
          {
            id: 'api',
            name: 'Core API',
            group: 'Platform',
            status: 'operational',
            uptimePercentage: 100,
            latencyMs: 32,
            history: ['up', 'down'],
            historyDays: ['2026-04-24', '2026-04-25'],
            locations: [],
            notes: 'Last checked 2026-04-25T08:00:00.000Z',
          },
        ]}
      />
    )

    expect(html).toContain('aria-label="Inspect Friday, 24 April 2026: Operational"')
    expect(html).toContain('aria-pressed="false"')
  })

  it('renders a service detail view with filtered incidents and copyable badge snippets', () => {
    const html = renderToStaticMarkup(
      <ServiceDetailPage
        serviceId="api"
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          services: [
            {
              id: 'api',
              name: 'Core API',
              group: 'Platform',
              status: 'operational',
              uptimePercentage: 99.9,
              latencyMs: 42,
              history: ['up'],
              historyDays: ['2026-04-25'],
              locations: [{ label: 'iad', uptimePercentage: 99.9, history: ['up'], latencyMs: 42 }],
              notes: 'Last checked 2026-04-25T08:00:00.000Z',
            },
          ],
          incidents: [
            {
              id: 'inc-api',
              title: 'Core API incident',
              status: 'resolved',
              impact: 'minor',
              startedAt: '2026-04-24T08:00:00.000Z',
              resolvedAt: '2026-04-24T08:10:00.000Z',
              summary: 'Core API has recovered.',
              services: ['api'],
            },
            {
              id: 'inc-other',
              title: 'Other service incident',
              status: 'open',
              impact: 'major',
              startedAt: '2026-04-25T08:00:00.000Z',
              summary: 'Unrelated outage.',
              services: ['worker'],
            },
          ],
        }}
      />
    )

    expect(html).toContain('Back to all services')
    expect(html).toContain('Core API')
    expect(html).toContain('/api/public/badge/api.svg')
    expect(html).toContain('[![Core API status]')
    expect(html).toContain('&lt;img src=&quot;/api/public/badge/api.svg&quot;')
    expect(html).toContain('Core API incident')
    expect(html).toContain('(10 min)')
    expect(html).not.toContain('Other service incident')
  })

  it('renders the 90-day latency chart when latencyHistory contains samples', () => {
    const html = renderToStaticMarkup(
      <ServiceDetailPage
        serviceId="api"
        snapshot={{
          ...EMPTY_STATUS_SNAPSHOT,
          services: [
            {
              id: 'api',
              name: 'Core API',
              group: 'Platform',
              status: 'operational',
              uptimePercentage: 99.9,
              latencyMs: 42,
              history: ['up', 'up', 'up'],
              historyDays: ['2026-04-23', '2026-04-24', '2026-04-25'],
              latencyHistory: [30, 42, 60],
              locations: [],
              notes: 'Last checked 2026-04-25T08:00:00.000Z',
            },
          ],
        }}
      />
    )

    expect(html).toContain('Response time (90 days)')
    expect(html).toContain('30 ms')
    expect(html).toContain('44 ms')
    expect(html).toContain('60 ms')
    expect(html).toContain('latency-chart__line')
  })

  it('renders a not-found state for an unknown service id', () => {
    const html = renderToStaticMarkup(
      <ServiceDetailPage loadState="ready" serviceId="missing" snapshot={EMPTY_STATUS_SNAPSHOT} />
    )

    expect(html).toContain('Service not found')
    expect(html).toContain('No configured service matches &quot;missing&quot;.')
  })
})
