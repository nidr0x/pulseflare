import { describe, expect, it, vi } from 'vitest'
import type { StatusConfig } from '@pulseflare/schema'
import type { ObservabilityLogger } from '../observability'

import { runScheduledChecks } from './scheduler'
import { dispatchPendingNotifications } from './notification-engine'
import { createMigrationBackedD1Database } from '../testing/sqlite-d1'

const silentLogger = { info() {}, warn() {}, error() {} } as unknown as ObservabilityLogger

const downProbe = async () => new Response('down', { status: 503 })
const upProbe = async () => new Response('ok')

function createEnv(
  database: D1Database,
  services: StatusConfig['services'],
  providers: StatusConfig['notifications']['providers'] = [],
  maintenances: StatusConfig['maintenances'] = [],
  gitSha?: string
) {
  return {
    PULSEFLARE_D1: database,
    PULSEFLARE_GIT_SHA: gitSha,
    STATUS_CONFIG: {
      site: { name: 'Pulseflare' },
      services,
      notifications: { providers },
      maintenances,
    },
  } as never
}

function apiService(): StatusConfig['services'][number] {
  return {
    id: 'api',
    name: 'API',
    checks: [{ type: 'http', url: 'https://check.example.com/health' }],
  }
}

describe('scheduler lifecycle (real migrations)', () => {
  // The scheduler lease release writes wall-clock time, so all checkedAt values
  // must stay comfortably ahead of real time while preserving relative deltas.
  const base = Date.now()

  it('stores the deployed Worker SHA on its completed scheduler run', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const gitSha = 'deployed-commit-123'

    await runScheduledChecks(
      createEnv(database, [apiService()], [], [], gitSha),
      upProbe,
      new Date(base).toISOString(),
      upProbe,
      silentLogger
    )

    expect(raw.prepare('SELECT git_sha, status FROM scheduler_runs').get()).toEqual({
      git_sha: gitSha,
      status: 'succeeded',
    })
  })

  it('skips a run when another owner holds an unexpired lease, then steals it after expiry', async () => {
    const { database, raw } = createMigrationBackedD1Database()

    raw
      .prepare(
        'INSERT INTO scheduler_lease (id, locked_until, owner_id, last_pruned_at) VALUES (1, ?, ?, NULL)'
      )
      .run(new Date(base + 2 * 60_000).toISOString(), 'other-owner')

    const skipped = await runScheduledChecks(
      createEnv(database, [apiService()]),
      upProbe,
      new Date(base).toISOString(),
      upProbe,
      silentLogger
    )

    expect(skipped).toMatchObject({ servicesChecked: 0, upCount: 0, downCount: 0 })
    expect(raw.prepare('SELECT owner_id FROM scheduler_lease WHERE id = 1').get()).toMatchObject({
      owner_id: 'other-owner',
    })
    expect(raw.prepare('SELECT COUNT(*) AS count FROM scheduler_runs').get()).toMatchObject({
      count: 0,
    })

    const stolen = await runScheduledChecks(
      createEnv(database, [apiService()]),
      upProbe,
      new Date(base + 6 * 60_000).toISOString(),
      upProbe,
      silentLogger
    )

    expect(stolen).toMatchObject({ servicesChecked: 1, upCount: 1, downCount: 0 })
    expect(raw.prepare('SELECT COUNT(*) AS count FROM scheduler_runs').get()).toMatchObject({
      count: 1,
    })
    expect(raw.prepare('SELECT owner_id FROM scheduler_lease WHERE id = 1').get()).toMatchObject({
      owner_id: null,
    })
  })

  it('records the actual completion time while check results and snapshots keep checkedAt', async () => {
    vi.useFakeTimers()
    try {
      const { database, raw } = createMigrationBackedD1Database()
      const checkedAt = new Date(base).toISOString()
      const finishedAt = new Date(base + 10_000).toISOString()
      vi.setSystemTime(new Date(checkedAt))

      await runScheduledChecks(
        createEnv(database, [apiService()]),
        async () => {
          vi.setSystemTime(new Date(finishedAt))
          return new Response('down', { status: 503 })
        },
        checkedAt,
        upProbe,
        silentLogger
      )

      const run = raw.prepare('SELECT started_at, finished_at FROM scheduler_runs').get() as {
        started_at: string
        finished_at: string
      }
      expect(run.started_at).toBe(checkedAt)
      expect(run.finished_at).toBe(finishedAt)
      expect(Date.parse(run.finished_at)).toBeGreaterThan(Date.parse(run.started_at))
      expect(raw.prepare('SELECT recorded_at FROM check_results').get()).toMatchObject({
        recorded_at: checkedAt,
      })
      expect(raw.prepare('SELECT updated_at FROM snapshot_state').get()).toMatchObject({
        updated_at: checkedAt,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists daily per-location rollups for each scheduled run', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(database, [apiService()])
    const checkedAt = new Date(base).toISOString()

    await runScheduledChecks(env, downProbe, checkedAt, upProbe, silentLogger)
    await runScheduledChecks(env, downProbe, new Date(base + 6 * 60_000).toISOString(), upProbe, silentLogger)

    const rollups = raw
      .prepare(
        'SELECT service_id, day, location_label, up_count, down_count, last_latency_ms FROM daily_check_rollups ORDER BY day'
      )
      .all() as unknown as Array<{
      service_id: string
      day: string
      location_label: string
      up_count: number
      down_count: number
      last_latency_ms: number | null
    }>

    const day = checkedAt.slice(0, 10)
    expect(rollups).toEqual([
      {
        service_id: 'api',
        day,
        location_label: 'default',
        up_count: 0,
        down_count: 2,
        // Failed HTTP checks still record their observed latency; the value is
        // a real elapsed-time measurement, so only assert the type here.
        last_latency_ms: expect.any(Number),
      },
    ])

    const incidents = raw.prepare('SELECT COUNT(*) AS count FROM incidents').get() as {
      count: number
    }

    expect(incidents.count).toBe(1)
  })

  it('rolls back an opening incident when its outbox insert fails', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    raw.exec(`
      CREATE TRIGGER fail_notification_outbox_insert
      BEFORE INSERT ON notification_outbox
      BEGIN
        SELECT RAISE(ABORT, 'injected outbox failure');
      END;
    `)

    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1 }],
      [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }]
    )

    await expect(
      runScheduledChecks(env, downProbe, new Date(base).toISOString(), upProbe, silentLogger)
    ).rejects.toThrow('injected outbox failure')

    expect(raw.prepare('SELECT COUNT(*) AS count FROM incidents').get()).toMatchObject({ count: 0 })
    expect(raw.prepare('SELECT COUNT(*) AS count FROM notification_outbox').get()).toMatchObject({ count: 0 })
  })

  it('stores the persisted incident ID in the opening outbox row and payload', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1 }],
      [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }]
    )

    await runScheduledChecks(
      env,
      downProbe,
      new Date(base).toISOString(),
      async () => new Response(null, { status: 202 }),
      silentLogger
    )

    const row = raw
      .prepare(
        `
          SELECT incidents.id, notification_outbox.incident_id, notification_outbox.payload_json
          FROM incidents
          JOIN notification_outbox ON notification_outbox.service_id = incidents.service_id
          WHERE incidents.status = 'open' AND notification_outbox.event = 'incident_opened'
        `
      )
      .get() as { id: string; incident_id: string; payload_json: string }

    expect(row.incident_id).toBe(row.id)
    expect(JSON.parse(row.payload_json).incidentId).toBe(row.id)
  })

  it('queues a suppressed opening once an outage persists beyond maintenance', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const checkedAt = new Date(base + 60_000).toISOString()
    const maintenance = {
      id: 'api-maintenance',
      title: 'API maintenance',
      body: 'Planned work.',
      start: new Date(base).toISOString(),
      end: new Date(base + 5 * 60_000).toISOString(),
      services: ['api'],
    }
    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1 }],
      [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }],
      [maintenance]
    )
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))

    await runScheduledChecks(env, downProbe, checkedAt, fetcher, silentLogger)
    expect(fetcher).not.toHaveBeenCalled()
    expect(raw.prepare('SELECT status, suppressed FROM notification_outbox').get()).toMatchObject({
      status: 'pending',
      suppressed: 1,
    })

    await runScheduledChecks(env, downProbe, new Date(base + 6 * 60_000).toISOString(), fetcher, silentLogger)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(raw.prepare('SELECT status, suppressed FROM notification_outbox').get()).toMatchObject({
      status: 'delivered',
      suppressed: 0,
    })
    expect(raw.prepare("SELECT COUNT(*) AS count FROM notification_outbox WHERE event = 'incident_opened'").get())
      .toMatchObject({ count: 1 })
  })

  it('does not send a resolution for an opening suppressed throughout maintenance', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const maintenance = {
      id: 'api-maintenance',
      title: 'API maintenance',
      body: 'Planned work.',
      start: new Date(base).toISOString(),
      end: new Date(base + 5 * 60_000).toISOString(),
      services: ['api'],
    }
    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1, recoveryThreshold: 1 }],
      [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }],
      [maintenance]
    )
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))

    await runScheduledChecks(env, downProbe, new Date(base + 60_000).toISOString(), fetcher, silentLogger)
    await runScheduledChecks(env, upProbe, new Date(base + 2 * 60_000).toISOString(), fetcher, silentLogger)

    expect(fetcher).not.toHaveBeenCalled()
    expect(raw.prepare('SELECT event, status, suppressed FROM notification_outbox').all()).toEqual([
      { event: 'incident_opened', status: 'failed', suppressed: 1 },
    ])
  })

  it('still sends the resolution for an incident whose opening was already delivered', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const maintenance = {
      id: 'api-maintenance',
      title: 'API maintenance',
      body: 'Planned work.',
      start: new Date(base + 60_000).toISOString(),
      end: new Date(base + 10 * 60_000).toISOString(),
      services: ['api'],
    }
    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1, recoveryThreshold: 1 }],
      [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }],
      [maintenance]
    )
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }))

    await runScheduledChecks(env, downProbe, new Date(base).toISOString(), fetcher, silentLogger)
    await runScheduledChecks(env, downProbe, new Date(base + 2 * 60_000).toISOString(), fetcher, silentLogger)
    await runScheduledChecks(env, upProbe, new Date(base + 3 * 60_000).toISOString(), fetcher, silentLogger)

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(raw
      .prepare('SELECT event, status, suppressed FROM notification_outbox ORDER BY event')
      .all()).toEqual([
      { event: 'incident_opened', status: 'delivered', suppressed: 0 },
      { event: 'incident_resolved', status: 'delivered', suppressed: 0 },
    ])
  })

  it('sends a resolution only to providers that received an opening event', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(
      database,
      [{ ...apiService(), failureThreshold: 1, recoveryThreshold: 1 }],
      [
        { id: 'delivered', type: 'webhook', url: 'https://hooks.example.com/delivered' },
        { id: 'unavailable', type: 'webhook', url: 'https://hooks.example.com/unavailable' },
      ]
    )
    const fetcher = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/unavailable')
        ? new Response(null, { status: 503 })
        : new Response(null, { status: 204 })
    )

    await runScheduledChecks(env, downProbe, new Date(base).toISOString(), fetcher, silentLogger)
    await runScheduledChecks(env, upProbe, new Date(base + 10_000).toISOString(), fetcher, silentLogger)

    const events = raw
      .prepare('SELECT provider_id, event, status, blocked_until_open FROM notification_outbox ORDER BY provider_id, event')
      .all()
    expect(events).toEqual([
      { provider_id: 'delivered', event: 'incident_opened', status: 'delivered', blocked_until_open: 0 },
      { provider_id: 'delivered', event: 'incident_resolved', status: 'delivered', blocked_until_open: 0 },
      { provider_id: 'unavailable', event: 'incident_opened', status: 'retrying', blocked_until_open: 0 },
      { provider_id: 'unavailable', event: 'incident_resolved', status: 'pending', blocked_until_open: 1 },
    ])
  })

  it('retries ambiguous opening delivery with the same ID before releasing a queued resolution', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const provider = { id: 'ops', type: 'webhook' as const, url: 'https://hooks.example.com/status' }
    const service = { ...apiService(), failureThreshold: 1, recoveryThreshold: 1 }
    const env = createEnv(database, [service], [provider])
    const deliveryIds: string[] = []
    let attempts = 0
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      deliveryIds.push(new Headers(init?.headers).get('X-Pulseflare-Delivery-Id') ?? '')
      attempts += 1
      if (attempts === 1) throw new Error('socket timeout after possible delivery')
      return new Response(null, { status: 204 })
    })

    await runScheduledChecks(env, downProbe, new Date(base).toISOString(), fetcher, silentLogger)
    await runScheduledChecks(env, upProbe, new Date(base + 10_000).toISOString(), fetcher, silentLogger)
    expect(raw
      .prepare("SELECT status, blocked_until_open FROM notification_outbox WHERE event = 'incident_resolved'")
      .get()).toMatchObject({ status: 'pending', blocked_until_open: 1 })

    const config: StatusConfig = {
      site: { name: 'Pulseflare' },
      services: [service],
      notifications: { providers: [provider] },
      maintenances: [],
    }
    await dispatchPendingNotifications(
      database,
      config,
      fetcher,
      new Date(base + 61_000),
      {},
      silentLogger
    )
    await dispatchPendingNotifications(
      database,
      config,
      fetcher,
      new Date(base + 62_000),
      {},
      silentLogger
    )

    expect(deliveryIds).toHaveLength(3)
    expect(deliveryIds[0]).toBe(deliveryIds[1])
    expect(deliveryIds[2]).not.toBe(deliveryIds[1])
    expect(raw
      .prepare('SELECT event, status, blocked_until_open FROM notification_outbox ORDER BY event')
      .all()).toEqual([
      { event: 'incident_opened', status: 'delivered', blocked_until_open: 0 },
      { event: 'incident_resolved', status: 'delivered', blocked_until_open: 0 },
    ])
  })

  it('prunes historical results beyond retention and records the prune time', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(database, [apiService()])
    const checkedAt = new Date(base).toISOString()
    const staleAt = new Date(base - 91 * 24 * 60 * 60_000).toISOString()

    raw
      .prepare(
        'INSERT INTO services (id, name, service_group, sort_order, is_active) VALUES (?, ?, NULL, 0, 1)'
      )
      .run('legacy', 'Legacy')
    raw
      .prepare(
        'INSERT INTO check_results (id, service_id, recorded_at, status, reason, location_label) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(crypto.randomUUID(), 'legacy', staleAt, 'up', 'legacy check', 'default')
    raw
      .prepare(
        'INSERT INTO latency_points (id, service_id, recorded_at, latency_ms, location_label) VALUES (?, ?, ?, ?, ?)'
      )
      .run(crypto.randomUUID(), 'legacy', staleAt, 42, 'default')
    raw
      .prepare(
        'INSERT INTO daily_check_rollups (service_id, day, location_label, up_count, down_count) VALUES (?, ?, ?, ?, ?)'
      )
      .run('legacy', staleAt.slice(0, 10), 'default', 1, 0)
    raw
      .prepare(
        'INSERT INTO daily_service_rollups (service_id, day, up_count, down_count, unknown_count) VALUES (?, ?, ?, ?, ?)'
      )
      .run('legacy', staleAt.slice(0, 10), 1, 0, 0)
    raw
      .prepare('INSERT INTO scheduler_runs (id, started_at, status) VALUES (?, ?, ?)')
      .run(crypto.randomUUID(), staleAt, 'succeeded')
    raw
      .prepare(
        'INSERT INTO notification_outbox (id, provider_id, event, incident_id, service_id, payload_json, status, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        crypto.randomUUID(),
        'ops',
        'incident_opened',
        'incident-1',
        'legacy',
        '{}',
        'delivered',
        1,
        staleAt,
        staleAt
      )

    await runScheduledChecks(env, upProbe, checkedAt, upProbe, silentLogger)

    const remaining = {
      oldResults: raw
        .prepare('SELECT COUNT(*) AS count FROM check_results WHERE service_id = ?')
        .get('legacy') as { count: number },
      oldLatency: raw
        .prepare('SELECT COUNT(*) AS count FROM latency_points WHERE service_id = ?')
        .get('legacy') as { count: number },
      oldRollups: raw
        .prepare('SELECT COUNT(*) AS count FROM daily_check_rollups WHERE service_id = ?')
        .get('legacy') as { count: number },
      oldServiceRollups: raw
        .prepare('SELECT COUNT(*) AS count FROM daily_service_rollups WHERE service_id = ?')
        .get('legacy') as { count: number },
      oldRuns: raw
        .prepare('SELECT COUNT(*) AS count FROM scheduler_runs WHERE started_at < ?')
        .get(checkedAt) as { count: number },
      oldOutbox: raw
        .prepare(
          "SELECT COUNT(*) AS count FROM notification_outbox WHERE service_id = ? AND status IN ('delivered', 'failed')"
        )
        .get('legacy') as { count: number },
      lease: raw
        .prepare('SELECT last_pruned_at FROM scheduler_lease WHERE id = 1')
        .get() as { last_pruned_at: string | null },
    }

    expect(remaining.oldResults.count).toBe(0)
    expect(remaining.oldLatency.count).toBe(0)
    expect(remaining.oldRollups.count).toBe(0)
    expect(remaining.oldServiceRollups.count).toBe(0)
    expect(remaining.oldRuns.count).toBe(0)
    expect(remaining.oldOutbox.count).toBe(0)
    expect(remaining.lease.last_pruned_at).toBe(checkedAt)

    const current = raw
      .prepare('SELECT COUNT(*) AS count FROM daily_check_rollups WHERE service_id = ?')
      .get('api') as { count: number }
    const currentServiceHistory = raw
      .prepare('SELECT COUNT(*) AS count FROM daily_service_rollups WHERE service_id = ?')
      .get('api') as { count: number }

    expect(current.count).toBe(1)
    expect(currentServiceHistory.count).toBe(1)
  })

  it('archives services removed from config and reactivates them when re-added', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const api = apiService()
    const blog: StatusConfig['services'][number] = {
      id: 'blog',
      name: 'Blog',
      checks: [{ type: 'http', url: 'https://blog.example.com' }],
    }

    await runScheduledChecks(
      createEnv(database, [api, blog]),
      upProbe,
      new Date(base).toISOString(),
      upProbe,
      silentLogger
    )
    expect(
      raw.prepare('SELECT id, is_active FROM services ORDER BY id').all() as unknown as Array<{
        id: string
        is_active: number
      }>
    ).toEqual([
      { id: 'api', is_active: 1 },
      { id: 'blog', is_active: 1 },
    ])

    await runScheduledChecks(
      createEnv(database, [blog]),
      upProbe,
      new Date(base + 6 * 60_000).toISOString(),
      upProbe,
      silentLogger
    )
    expect(
      raw.prepare('SELECT id, is_active FROM services ORDER BY id').all() as unknown as Array<{
        id: string
        is_active: number
      }>
    ).toEqual([
      { id: 'api', is_active: 0 },
      { id: 'blog', is_active: 1 },
    ])

    await runScheduledChecks(
      createEnv(database, [api]),
      upProbe,
      new Date(base + 12 * 60_000).toISOString(),
      upProbe,
      silentLogger
    )
    expect(
      raw.prepare('SELECT id, is_active FROM services ORDER BY id').all() as unknown as Array<{
        id: string
        is_active: number
      }>
    ).toEqual([
      { id: 'api', is_active: 1 },
      { id: 'blog', is_active: 0 },
    ])
  })
})
