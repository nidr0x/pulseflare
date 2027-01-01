import { describe, expect, it, vi } from 'vitest'
import type { StatusConfig } from '@pulseflare/schema'

import {
  buildNotificationDispatches,
  dispatchNotification,
  dispatchPendingNotifications,
  enqueueNotificationDispatches,
} from './notification-engine'

function createFakeDatabase(
  rows: Array<Record<string, unknown>>,
  claimChanges = 1,
  openIncidentId = 'incident-1'
) {
  const runs: unknown[][] = []
  const outbox: unknown[][] = []
  const database = {
    prepare(query: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all() {
              if (query.includes('FROM notification_outbox')) {
                return { results: rows }
              }

              return { results: [] }
            },
            async run() {
              runs.push(args)

              if (query.includes('INSERT INTO notification_outbox')) {
                const insertForOpenIncident = query.includes('FROM incidents')
                const [id, providerId, event] = args as [string, string, string]
                const incidentId = insertForOpenIncident ? openIncidentId : (args[3] as string)
                const serviceId = args[insertForOpenIncident ? 3 : 4] as string
                const payloadJson = insertForOpenIncident
                  ? JSON.stringify({ ...(JSON.parse(args[4] as string) as Record<string, unknown>), incidentId })
                  : (args[5] as string)

                if (
                  !insertForOpenIncident &&
                  query.includes("event = 'incident_opened'") &&
                  !outbox.some((row) => row[3] === incidentId && row[1] === providerId && row[2] === 'incident_opened')
                ) {
                  return
                }

                const deliveryKey = [incidentId, providerId, event].join('|')
                const duplicate = outbox.some((row) => [row[3], row[1], row[2]].join('|') === deliveryKey)

                if (!duplicate || !query.includes('ON CONFLICT DO NOTHING')) {
                  outbox.push([id, providerId, event, incidentId, serviceId, payloadJson])
                }
              }

              if (query.includes('SET claimed_by = ?, claimed_until = ?')) {
                return { meta: { changes: claimChanges } }
              }
            },
          }
        },
      }
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      for (const statement of statements) {
        await statement.run()
      }

      return []
    },
  }

  return { database: database as unknown as D1Database, runs, outbox }
}

const config = {
  site: { name: 'Pulseflare' },
  services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://api.example.com' }] }],
  notifications: {
    gracePeriodMinutes: 5,
    providers: [{ id: 'ops', type: 'webhook' as const, url: 'https://hooks.example.com/status' }],
  },
  maintenances: [],
} satisfies StatusConfig

describe('notification engine', () => {
  it('queues open notifications as immediately due once the incident is opened', async () => {
    const { database, runs } = createFakeDatabase([])

    await enqueueNotificationDispatches(database, config, {
      mutation: { action: 'open', status: 'open', latestReason: 'API failed' },
      incidentId: 'incident-1',
      serviceId: 'api',
      occurredAt: '2026-04-25T08:00:00.000Z',
    })

    expect(runs[0]).toEqual([
      expect.any(String),
      'ops',
      'incident_opened',
      'api',
      expect.stringContaining('API failed'),
      '2026-04-25T08:00:00.000Z',
      '2026-04-25T08:00:00.000Z',
      'api',
    ])
  })

  it('uses the persisted incident ID in both outbox columns and payload', async () => {
    const { database, outbox } = createFakeDatabase([], 1, 'persisted-incident')

    await enqueueNotificationDispatches(database, config, {
      mutation: { action: 'open', status: 'open', latestReason: 'API failed' },
      incidentId: 'candidate-incident',
      serviceId: 'api',
      occurredAt: '2026-04-25T08:00:00.000Z',
    })

    expect(outbox[0]?.[3]).toBe('persisted-incident')
    expect(JSON.parse(String(outbox[0]?.[5])).incidentId).toBe('persisted-incident')
  })

  it('does not enqueue incident_resolved when no incident_opened notification was queued', async () => {
    const { database, outbox } = createFakeDatabase([])

    await enqueueNotificationDispatches(database, config, {
      mutation: { action: 'resolve', status: 'resolved', latestReason: 'Recovered' },
      incidentId: 'incident-1',
      serviceId: 'api',
      occurredAt: '2026-04-25T08:10:00.000Z',
    })

    expect(outbox).toHaveLength(0)
  })

  it('does not enqueue the same incident delivery twice', async () => {
    const { database, outbox } = createFakeDatabase([])
    const input = {
      mutation: { action: 'open' as const, status: 'open' as const, latestReason: 'API failed' },
      incidentId: 'incident-1',
      serviceId: 'api',
      occurredAt: '2026-04-25T08:00:00.000Z',
    }

    await enqueueNotificationDispatches(database, config, input)
    await enqueueNotificationDispatches(database, config, input)

    expect(outbox).toHaveLength(1)
  })

  it('delivers pending webhooks and marks them delivered', async () => {
    const { database, runs } = createFakeDatabase([
      {
        id: 'outbox-1',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({ event: 'incident_opened', incidentId: 'incident-1' }),
        attempts: 0,
      },
    ])
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    await dispatchPendingNotifications(
      database,
      config,
      fetcher,
      new Date('2026-04-25T08:05:00.000Z'),
      {},
      logger
    )

    expect(fetcher).toHaveBeenCalledWith(
      'https://hooks.example.com/status',
      expect.objectContaining({ method: 'POST' })
    )
    expect(runs.at(-1)).toEqual(['2026-04-25T08:05:00.000Z', 'outbox-1', expect.any(String)])
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toMatchObject({
      component: 'pulseflare-worker',
      event: 'notification.delivered',
      notificationEvent: 'incident_opened',
      providerId: 'ops',
      incidentId: 'incident-1',
      attempts: 1,
    })
  })

  it('uses the interpolated body template as GET query parameters for outbox delivery', async () => {
    const getConfig = {
      ...config,
      notifications: {
        ...config.notifications,
        providers: [
          {
            id: 'ops',
            type: 'webhook' as const,
            url: 'https://hooks.example.com/status?source=worker',
            method: 'GET' as const,
            bodyTemplate: {
              service: '$SERVICE_NAME',
              status: '$STATUS',
              details: { reason: '$REASON', serviceId: '$SERVICE_ID' },
              checkedAt: '$CHECKED_AT',
              omitted: null,
            },
          },
        ],
      },
    } satisfies StatusConfig
    const { database } = createFakeDatabase([
      {
        id: 'outbox-1',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({
          event: 'incident_opened',
          incidentId: 'incident-1',
          serviceId: 'api',
          serviceName: 'API',
          status: 'open',
          reason: 'API failed',
          occurredAt: '2026-04-25T08:00:00.000Z',
        }),
        attempts: 0,
      },
    ])
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    )

    await dispatchPendingNotifications(
      database,
      getConfig,
      fetcher,
      new Date('2026-04-25T08:05:00.000Z')
    )

    const [url, init] = fetcher.mock.calls[0] ?? []
    const query = new URL(String(url)).searchParams
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    expect(query.get('source')).toBe('worker')
    expect(query.get('service')).toBe('API')
    expect(query.get('status')).toBe('down')
    expect(query.get('details')).toBe('{"reason":"API failed","serviceId":"api"}')
    expect(query.get('checkedAt')).toBe('2026-04-25T08:00:00.000Z')
    expect(query.has('omitted')).toBe(false)
    expect(query.has('incidentId')).toBe(false)
  })

  it('schedules a retry when a webhook fails', async () => {
    const { database, runs } = createFakeDatabase([
      {
        id: 'outbox-1',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({ event: 'incident_opened', incidentId: 'incident-1' }),
        attempts: 0,
      },
    ])
    const fetcher = vi.fn(async () => new Response(null, { status: 503 }))
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    await dispatchPendingNotifications(
      database,
      config,
      fetcher,
      new Date('2026-04-25T08:05:00.000Z'),
      {},
      logger
    )

    expect(runs.at(-1)).toEqual([
      'retrying',
      1,
      '2026-04-25T08:06:00.000Z',
      'Webhook returned HTTP 503',
      'outbox-1',
      expect.any(String),
    ])
    expect(JSON.parse(logger.error.mock.calls[0]?.[0])).toMatchObject({
      component: 'pulseflare-worker',
      event: 'notification.failed',
      notificationEvent: 'incident_opened',
      providerId: 'ops',
      incidentId: 'incident-1',
      attempts: 1,
      status: 'retrying',
    })
  })

  it('schedules a retry using Retry-After seconds and HTTP-date headers', async () => {
    const { database: dbSeconds, runs: runsSeconds } = createFakeDatabase([
      {
        id: 'outbox-429-sec',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({ event: 'incident_opened', incidentId: 'incident-1' }),
        attempts: 0,
      },
    ])
    const fetcherSeconds = vi.fn(
      async () => new Response(null, { status: 429, headers: { 'retry-after': '180' } })
    )

    await dispatchPendingNotifications(
      dbSeconds,
      config,
      fetcherSeconds,
      new Date('2026-04-25T08:05:00.000Z'),
      {},
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    )

    expect(runsSeconds.at(-1)).toEqual([
      'retrying',
      1,
      '2026-04-25T08:08:00.000Z',
      'Webhook returned HTTP 429',
      'outbox-429-sec',
      expect.any(String),
    ])

    const { database: dbDate, runs: runsDate } = createFakeDatabase([
      {
        id: 'outbox-429-date',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({ event: 'incident_opened', incidentId: 'incident-1' }),
        attempts: 0,
      },
    ])
    const fetcherDate = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: { 'retry-after': 'Sat, 25 Apr 2026 08:15:00 GMT' },
        })
    )

    await dispatchPendingNotifications(
      dbDate,
      config,
      fetcherDate,
      new Date('2026-04-25T08:05:00.000Z'),
      {},
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    )

    expect(runsDate.at(-1)).toEqual([
      'retrying',
      1,
      '2026-04-25T08:15:00.000Z',
      'Webhook returned HTTP 429',
      'outbox-429-date',
      expect.any(String),
    ])
  })

  it('does not deliver an outbox row already claimed by another dispatcher', async () => {
    const { database } = createFakeDatabase(
      [
        {
          id: 'outbox-1',
          provider_id: 'ops',
          event: 'incident_opened',
          incident_id: 'incident-1',
          service_id: 'api',
          payload_json: JSON.stringify({ event: 'incident_opened', incidentId: 'incident-1' }),
          attempts: 0,
        },
      ],
      0
    )
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))

    await dispatchPendingNotifications(database, config, fetcher, new Date('2026-04-25T08:05:00.000Z'))

    expect(fetcher).not.toHaveBeenCalled()
  })

  it('filters dispatches by provider minImpact', () => {
    const providers = [
      { id: 'all', type: 'ntfy' as const, topic: 'all' },
      { id: 'major-only', type: 'ntfy' as const, topic: 'major', minImpact: 'major' as const },
    ]
    const mutation = { action: 'open' as const, status: 'open' as const, latestReason: 'HTTP 500' }

    expect(buildNotificationDispatches(mutation, providers, 'minor')).toEqual([
      { providerId: 'all', event: 'incident_opened' },
    ])
    expect(buildNotificationDispatches(mutation, providers, 'major')).toEqual([
      { providerId: 'all', event: 'incident_opened' },
      { providerId: 'major-only', event: 'incident_opened' },
    ])
  })

  it('delivers native discord, slack, telegram, and ntfy notifications', async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 })
    )
    const context = {
      event: 'incident_opened' as const,
      serviceId: 'api',
      serviceName: 'Core API',
      status: 'down' as const,
      reason: 'HTTP 503',
      checkedAt: '2026-04-25T08:00:00.000Z',
    }

    await dispatchNotification(
      { id: 'discord-ops', type: 'discord', secretName: 'DISCORD_URL', username: 'Pulseflare' },
      context,
      fetcher,
      { DISCORD_URL: 'https://discord.com/api/webhooks/1/abc' }
    )
    const [discordUrl, discordInit] = fetcher.mock.calls[0] ?? []
    expect(discordUrl).toBe('https://discord.com/api/webhooks/1/abc')
    expect(JSON.parse(String(discordInit?.body))).toMatchObject({
      username: 'Pulseflare',
      embeds: [{ title: '[DOWN] Core API', description: 'HTTP 503', color: 0xdc2626 }],
    })

    await dispatchNotification(
      {
        id: 'slack-ops',
        type: 'slack',
        webhookUrl: 'https://hooks.slack.com/services/T/B/X',
        channel: '#ops',
      },
      { ...context, event: 'incident_resolved', status: 'up', reason: 'HTTP 200' },
      fetcher
    )
    const [slackUrl, slackInit] = fetcher.mock.calls[1] ?? []
    expect(slackUrl).toBe('https://hooks.slack.com/services/T/B/X')
    expect(JSON.parse(String(slackInit?.body))).toMatchObject({
      channel: '#ops',
      text: '[RESOLVED] Core API',
      attachments: [{ color: '#16a34a', title: '[RESOLVED] Core API' }],
    })

    await dispatchNotification(
      { id: 'tg-ops', type: 'telegram', chatId: '-1001', secretName: 'TG_TOKEN', disableNotification: true },
      context,
      fetcher,
      { TG_TOKEN: '12345:secret' }
    )
    const [tgUrl, tgInit] = fetcher.mock.calls[2] ?? []
    expect(tgUrl).toBe('https://api.telegram.org/bot12345%3Asecret/sendMessage')
    expect(JSON.parse(String(tgInit?.body))).toMatchObject({
      chat_id: '-1001',
      disable_notification: true,
    })

    await dispatchNotification(
      { id: 'ntfy-ops', type: 'ntfy', topic: 'homelab', secretName: 'NTFY_TOKEN' },
      context,
      fetcher,
      { NTFY_TOKEN: 'tk_test' }
    )
    const [ntfyUrl, ntfyInit] = fetcher.mock.calls[3] ?? []
    const ntfyHeaders = new Headers(ntfyInit?.headers)
    expect(ntfyUrl).toBe('https://ntfy.sh')
    expect(ntfyHeaders.get('authorization')).toBe('Bearer tk_test')
    expect(ntfyHeaders.get('content-type')).toContain('application/json')
    expect(JSON.parse(String(ntfyInit?.body))).toEqual({
      topic: 'homelab',
      title: '[DOWN] Core API',
      message: 'HTTP 503',
      priority: 4,
      tags: ['rotating_light'],
    })
  })

  it('handles non-ASCII service names in ntfy and cancels response bodies on all providers', async () => {
    const cancel = vi.fn(async () => undefined)
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { cancel },
    })) as unknown as typeof fetch

    await dispatchNotification(
      { id: 'ntfy-unicode', type: 'ntfy', topic: 'alerts' },
      {
        event: 'incident_opened',
        serviceId: 'api',
        serviceName: 'Core API 🚨',
        status: 'down',
        reason: 'Timeout',
        checkedAt: '2026-04-25T08:00:00.000Z',
      },
      fetcher
    )

    expect(cancel).toHaveBeenCalledTimes(1)

    const errorCancel = vi.fn(async () => undefined)
    const failingFetcher = vi.fn(async () => ({
      ok: false,
      status: 502,
      body: { cancel: errorCancel },
    })) as unknown as typeof fetch

    await expect(
      dispatchNotification(
        { id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' },
        {
          event: 'incident_opened',
          serviceId: 'api',
          serviceName: 'API',
          status: 'down',
          reason: 'HTTP 503',
          checkedAt: '2026-04-25T08:00:00.000Z',
        },
        failingFetcher
      )
    ).rejects.toThrow('Webhook returned HTTP 502')

    expect(errorCancel).toHaveBeenCalledTimes(1)
  })

  it('includes impact, siteUrl, and durationMs on resolved dispatches and template tokens', async () => {
    const richConfig = {
      site: { name: 'Pulseflare', url: 'https://status.example.com' },
      services: [
        {
          id: 'api',
          name: 'API',
          impact: 'major' as const,
          checks: [{ type: 'http' as const, url: 'https://api.example.com' }],
        },
      ],
      notifications: {
        providers: [
          {
            id: 'ops',
            type: 'webhook' as const,
            url: 'https://hooks.example.com/status',
            bodyTemplate: {
              impact: '$IMPACT',
              siteUrl: '$SITE_URL',
              durationMs: '$DURATION_MS',
            },
          },
        ],
      },
      maintenances: [],
    } satisfies StatusConfig

    const { database: openDb, outbox } = createFakeDatabase([])
    await enqueueNotificationDispatches(openDb, richConfig, {
      mutation: { action: 'open', status: 'open', latestReason: 'HTTP 503' },
      incidentId: 'incident-1',
      serviceId: 'api',
      serviceName: 'API',
      occurredAt: '2026-04-25T08:00:00.000Z',
    })

    await enqueueNotificationDispatches(openDb, richConfig, {
      mutation: { action: 'resolve', status: 'resolved', latestReason: 'HTTP 200' },
      incidentId: 'incident-1',
      serviceId: 'api',
      serviceName: 'API',
      occurredAt: '2026-04-25T08:07:30.000Z',
      openedAt: '2026-04-25T08:00:00.000Z',
    })

    const resolvedPayload = JSON.parse(String(outbox[1]?.[5])) as Record<string, unknown>
    expect(resolvedPayload).toMatchObject({
      impact: 'major',
      siteUrl: 'https://status.example.com',
      durationMs: 450_000,
    })

    const { database: dispatchDb } = createFakeDatabase([
      {
        id: 'outbox-2',
        provider_id: 'ops',
        event: 'incident_resolved',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify(resolvedPayload),
        attempts: 0,
      },
    ])
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    )

    await dispatchPendingNotifications(dispatchDb, richConfig, fetcher, new Date('2026-04-25T08:08:00.000Z'))

    const [, init] = fetcher.mock.calls[0] ?? []
    expect(JSON.parse(String(init?.body))).toEqual({
      impact: 'major',
      siteUrl: 'https://status.example.com',
      durationMs: '450000',
    })
  })

  it('marks permanent 4xx notification errors as failed immediately', async () => {
    const { database, runs } = createFakeDatabase([
      {
        id: 'outbox-404',
        provider_id: 'ops',
        event: 'incident_opened',
        incident_id: 'incident-1',
        service_id: 'api',
        payload_json: JSON.stringify({
          event: 'incident_opened',
          incidentId: 'incident-1',
          serviceId: 'api',
          reason: 'API failed',
          occurredAt: '2026-04-25T08:00:00.000Z',
          status: 'open',
        }),
        attempts: 0,
      },
    ])
    const fetcher = vi.fn(async () => new Response(null, { status: 404 }))

    await dispatchPendingNotifications(database, config, fetcher, new Date('2026-04-25T08:01:00.000Z'))

    const failureUpdate = runs.find((args) => args[0] === 'failed' || args[0] === 'retrying')
    expect(failureUpdate?.[0]).toBe('failed')
    expect(failureUpdate?.[1]).toBe(1)
  })

  it('keeps retrying transient 408, 429, and 500 notification errors', async () => {
    for (const status of [408, 429, 500]) {
      const { database, runs } = createFakeDatabase([
        {
          id: `outbox-${status}`,
          provider_id: 'ops',
          event: 'incident_opened',
          incident_id: 'incident-1',
          service_id: 'api',
          payload_json: JSON.stringify({
            event: 'incident_opened',
            incidentId: 'incident-1',
            serviceId: 'api',
            reason: 'API failed',
            occurredAt: '2026-04-25T08:00:00.000Z',
            status: 'open',
          }),
          attempts: 0,
        },
      ])
      const fetcher = vi.fn(async () => new Response(null, { status }))

      await dispatchPendingNotifications(database, config, fetcher, new Date('2026-04-25T08:01:00.000Z'))

      const failureUpdate = runs.find((args) => args[0] === 'failed' || args[0] === 'retrying')
      expect(failureUpdate?.[0]).toBe('retrying')
      expect(failureUpdate?.[1]).toBe(1)
    }
  })
})
