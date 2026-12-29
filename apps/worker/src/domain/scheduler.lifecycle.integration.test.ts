import { describe, expect, it, vi } from 'vitest'
import type { StatusConfig } from '@pulseflare/schema'
import type { ObservabilityLogger } from '../observability'

import { runScheduledChecks } from './scheduler'
import { createMigrationBackedD1Database } from '../testing/sqlite-d1'

const silentLogger = { info() {}, warn() {}, error() {} } as unknown as ObservabilityLogger

const downProbe = async () => new Response('down', { status: 503 })
const upProbe = async () => new Response('ok')

function createEnv(
  database: D1Database,
  services: StatusConfig['services'],
  providers: StatusConfig['notifications']['providers'] = []
) {
  return {
    PULSEFLARE_D1: database,
    STATUS_CONFIG: {
      site: { name: 'Pulseflare' },
      services,
      notifications: { providers },
      maintenances: [],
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

      const run = raw.prepare('SELECT id, started_at, finished_at FROM scheduler_runs').get() as {
        id: string
        started_at: string
        finished_at: string
      }
      expect(run.id).toBe('latest')
      expect(run.started_at).toBe(checkedAt)
      expect(run.finished_at).toBe(finishedAt)
      expect(Date.parse(run.finished_at)).toBeGreaterThan(Date.parse(run.started_at))
      expect(raw.prepare('SELECT COUNT(*) AS count FROM check_results').get()).toMatchObject({
        count: 0,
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
        last_latency_ms: null,
      },
    ])

    const incidents = raw.prepare('SELECT COUNT(*) AS count FROM incidents').get() as {
      count: number
    }

    expect(incidents.count).toBe(1)
  })

  it('does not overwrite recorded healthy latency when a later check fails', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(database, [apiService()])
    const firstCheck = new Date(base).toISOString()
    const secondCheck = new Date(base + 6 * 60_000).toISOString()

    await runScheduledChecks(env, upProbe, firstCheck, upProbe, silentLogger)
    const initialRow = raw
      .prepare('SELECT last_latency_ms, last_latency_at FROM daily_check_rollups WHERE service_id = ?')
      .get('api') as { last_latency_ms: number | null; last_latency_at: string | null }

    expect(initialRow.last_latency_ms).toEqual(expect.any(Number))
    expect(initialRow.last_latency_at).toBe(firstCheck)

    await runScheduledChecks(env, downProbe, secondCheck, upProbe, silentLogger)
    const afterDownRow = raw
      .prepare('SELECT up_count, down_count, last_latency_ms, last_latency_at FROM daily_check_rollups WHERE service_id = ?')
      .get('api') as { up_count: number; down_count: number; last_latency_ms: number | null; last_latency_at: string | null }

    expect(afterDownRow).toEqual({
      up_count: 1,
      down_count: 1,
      last_latency_ms: initialRow.last_latency_ms,
      last_latency_at: firstCheck,
    })
  })

  it('does not send a phantom resolved webhook when an incident opened during maintenance recovers afterwards', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const infoLogs: string[] = []
    const logger = {
      info(message: string) {
        infoLogs.push(message)
      },
      warn() {},
      error() {},
    } as unknown as ObservabilityLogger
    const notifyFetcher = vi.fn(async () => new Response(null, { status: 202 }))
    const maintenanceStart = new Date(base - 60_000).toISOString()
    const duringMaintenance = new Date(base).toISOString()
    const maintenanceEnd = new Date(base + 3 * 60_000).toISOString()
    const afterMaintenance = new Date(base + 5 * 60_000).toISOString()

    const env = {
      PULSEFLARE_D1: database,
      STATUS_CONFIG: {
        site: { name: 'Pulseflare' },
        services: [{ ...apiService(), failureThreshold: 1, recoveryThreshold: 1 }],
        notifications: {
          providers: [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com/status' }],
        },
        maintenances: [
          {
            id: 'maint-1',
            title: 'Scheduled work',
            body: 'Working on API.',
            start: maintenanceStart,
            end: maintenanceEnd,
            services: ['api'],
          },
        ],
      },
    } as never

    await runScheduledChecks(env, downProbe, duringMaintenance, notifyFetcher, logger)
    await runScheduledChecks(env, upProbe, afterMaintenance, notifyFetcher, logger)

    const incidents = raw.prepare('SELECT status FROM incidents').all() as Array<{ status: string }>
    expect(incidents).toEqual([{ status: 'resolved' }])
    expect(raw.prepare('SELECT COUNT(*) AS count FROM notification_outbox').get()).toMatchObject({ count: 0 })
    expect(notifyFetcher).not.toHaveBeenCalled()
    expect(
      infoLogs
        .map((entry) => JSON.parse(entry) as { event: string; notificationsSuppressed?: boolean })
        .find((entry) => entry.event === 'incident.opened')
    ).toMatchObject({
      event: 'incident.opened',
      notificationsSuppressed: true,
    })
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
        'INSERT INTO daily_check_rollups (service_id, day, location_label, up_count, down_count) VALUES (?, ?, ?, ?, ?)'
      )
      .run('legacy', staleAt.slice(0, 10), 'default', 1, 0)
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
      oldRollups: raw
        .prepare('SELECT COUNT(*) AS count FROM daily_check_rollups WHERE service_id = ?')
        .get('legacy') as { count: number },
      runs: raw
        .prepare('SELECT id, started_at FROM scheduler_runs')
        .all() as unknown as Array<{ id: string; started_at: string }>,
      oldOutbox: raw
        .prepare(
          "SELECT COUNT(*) AS count FROM notification_outbox WHERE service_id = ? AND status IN ('delivered', 'failed')"
        )
        .get('legacy') as { count: number },
      lease: raw
        .prepare('SELECT last_pruned_at FROM scheduler_lease WHERE id = 1')
        .get() as { last_pruned_at: string | null },
    }

    expect(remaining.oldRollups.count).toBe(0)
    expect(remaining.runs).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'latest', started_at: checkedAt })])
    )
    expect(remaining.oldOutbox.count).toBe(0)
    expect(remaining.lease.last_pruned_at).toBe(checkedAt)

    const current = raw
      .prepare('SELECT COUNT(*) AS count FROM daily_check_rollups WHERE service_id = ?')
      .get('api') as { count: number }

    expect(current.count).toBe(1)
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

  it('skips writing scheduler_runs and snapshot_state when no services are due', async () => {
    const { database, raw } = createMigrationBackedD1Database()
    const env = createEnv(database, [{ ...apiService(), intervalMinutes: 10 }])
    const firstAt = new Date(base).toISOString()
    const secondAt = new Date(base + 5 * 60_000).toISOString()

    await runScheduledChecks(env, upProbe, firstAt, upProbe, silentLogger)
    const snapshotAfterFirst = raw
      .prepare('SELECT updated_at FROM snapshot_state WHERE id = 1')
      .get() as { updated_at: string }
    const runAfterFirst = raw
      .prepare("SELECT started_at FROM scheduler_runs WHERE id = 'latest'")
      .get() as { started_at: string }

    const skipped = await runScheduledChecks(env, upProbe, secondAt, upProbe, silentLogger)

    expect(skipped).toEqual({ servicesChecked: 0, upCount: 0, downCount: 0 })
    expect(raw.prepare('SELECT updated_at FROM snapshot_state WHERE id = 1').get()).toEqual(snapshotAfterFirst)
    expect(raw.prepare("SELECT started_at FROM scheduler_runs WHERE id = 'latest'").get()).toEqual(runAfterFirst)
  })
})
