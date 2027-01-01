import { describe, expect, it } from 'vitest'

import { createMigrationBackedD1Database } from '../testing/sqlite-d1'
import { runScheduledChecks } from '../domain/scheduler'
import { handleHeartbeatPing } from './heartbeat'

const BASE_CONFIG = {
  site: { name: 'Pulseflare' },
  services: [
    {
      id: 'backup-job',
      name: 'Nightly Backup',
      failureThreshold: 1,
      recoveryThreshold: 1,
      checks: [{ type: 'heartbeat' as const, maxAgeMinutes: 60, secretName: 'BACKUP_TOKEN' }],
    },
    {
      id: 'api',
      name: 'Public API',
      checks: [{ type: 'http' as const, url: 'https://api.example.com/health' }],
    },
  ],
  notifications: { providers: [] },
  maintenances: [],
}

describe('handleHeartbeatPing', () => {
  it('rejects non-POST requests and missing/non-heartbeat services', async () => {
    const { database } = createMigrationBackedD1Database()
    const env = { PULSEFLARE_D1: database, STATUS_CONFIG: BASE_CONFIG, BACKUP_TOKEN: 'secret-1' }

    const getResponse = await handleHeartbeatPing(
      new Request('https://status.example.com/api/heartbeat/backup-job', { method: 'GET' }),
      env,
      'backup-job'
    )
    expect(getResponse.status).toBe(405)

    const unknownResponse = await handleHeartbeatPing(
      new Request('https://status.example.com/api/heartbeat/missing', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-1' },
      }),
      env,
      'missing'
    )
    expect(unknownResponse.status).toBe(404)

    const nonHeartbeatResponse = await handleHeartbeatPing(
      new Request('https://status.example.com/api/heartbeat/api', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-1' },
      }),
      env,
      'api'
    )
    expect(nonHeartbeatResponse.status).toBe(404)
  })

  it('requires a valid bearer token and persists last_heartbeat_at for scheduler evaluation', async () => {
    const { database } = createMigrationBackedD1Database()
    const env = {
      PULSEFLARE_D1: database,
      STATUS_CONFIG: {
        ...BASE_CONFIG,
        services: [BASE_CONFIG.services[0]!],
      },
      BACKUP_TOKEN: 'secret-1',
    }
    const pingTime = new Date('2026-12-29T10:00:00.000Z')

    const unauthorized = await handleHeartbeatPing(
      new Request('https://status.example.com/api/heartbeat/backup-job', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong' },
      }),
      env,
      'backup-job',
      pingTime
    )
    expect(unauthorized.status).toBe(401)

    const ok = await handleHeartbeatPing(
      new Request('https://status.example.com/api/heartbeat/backup-job', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-1' },
      }),
      env,
      'backup-job',
      pingTime
    )
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({
      ok: true,
      serviceId: 'backup-job',
      receivedAt: '2026-12-29T10:00:00.000Z',
    })

    const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const freshRun = await runScheduledChecks(
      env,
      globalThis.fetch,
      '2026-12-29T10:30:00.000Z',
      globalThis.fetch,
      silentLogger
    )
    expect(freshRun).toMatchObject({ servicesChecked: 1, upCount: 1, downCount: 0 })

    // Reset the scheduler lease so the second run executes immediately in the test.
    const { raw } = createMigrationBackedD1Database()
    void raw
    await database.prepare('DELETE FROM scheduler_lease').run()

    const overdueRun = await runScheduledChecks(
      env,
      globalThis.fetch,
      '2026-12-29T11:30:00.000Z',
      globalThis.fetch,
      silentLogger
    )
    expect(overdueRun).toMatchObject({ servicesChecked: 1, upCount: 0, downCount: 1 })
  })
})
