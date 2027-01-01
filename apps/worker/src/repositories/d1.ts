export type PublicServiceStatusRecord = {
  id: string
  name: string
  group: string | null
  status: 'up' | 'down' | 'unknown'
  checkedAt: string | null
}

export type PublicServiceHistoryRecord = {
  uptimePercentage: number | null
  history: Array<'up' | 'degraded' | 'down' | 'unknown'>
  historyDays: string[]
  latencyHistory: Array<number | null>
  locations: PublicServiceLocationRecord[]
}

export type PublicServiceLocationRecord = {
  label: string
  uptimePercentage: number | null
  history: Array<'up' | 'degraded' | 'down' | 'unknown'>
  latencyMs: number | null
}

export type PublicIncidentRecord = {
  id: string
  serviceId: string
  serviceName: string
  status: 'open' | 'resolved'
  impact: 'minor' | 'major'
  latestReason: string | null
  openedAt: string
  resolvedAt: string | null
}

export type SchedulerRunRecord = {
  id: string
  startedAt: string
  finishedAt: string | null
  status: 'running' | 'succeeded' | 'failed'
  servicesChecked: number
  upCount: number
  downCount: number
  errorMessage: string | null
}

type D1Row = {
  id: string
  name: string
  service_group: string | null
  current_status: string | null
  checked_at: string | null
}

type DailyCheckRollupD1Row = {
  service_id: string
  day: string
  location_label: string
  up_count: number
  down_count: number
  last_latency_ms: number | null
  latency_sum_ms?: number | null
  latency_count?: number | null
}

type D1Result<T> = {
  results?: T[]
}

type IncidentD1Row = {
  id: string
  service_id: string
  service_name: string
  status: string
  impact: string
  latest_reason?: string | null
  opened_at: string
  resolved_at: string | null
}

type SchedulerRunD1Row = {
  id: string
  started_at: string
  finished_at: string | null
  status: string
  services_checked: number
  up_count: number
  down_count: number
  error_message: string | null
}

function mapCurrentStatus(currentStatus: string | null): PublicServiceStatusRecord['status'] {
  if (currentStatus === null) {
    return 'unknown'
  }

  if (currentStatus === 'up' || currentStatus === 'down') {
    return currentStatus
  }

  throw new Error(`Unexpected service status value: ${currentStatus}`)
}

export async function listPublicServiceStatuses(database: D1Database): Promise<PublicServiceStatusRecord[]> {
  const statement = database.prepare(`
    SELECT
      services.id,
      services.name,
      services.service_group,
      service_status.current_status,
      service_status.checked_at
    FROM services
    LEFT JOIN service_status ON service_status.service_id = services.id
    WHERE services.is_active = 1
    ORDER BY services.sort_order ASC, services.name ASC
  `)

  const result = (await statement.all()) as D1Result<D1Row>

  return (result.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    group: row.service_group,
    status: mapCurrentStatus(row.current_status),
    checkedAt: row.checked_at,
  }))
}

function getUtcDayKey(value: Date): string {
  return value.toISOString().slice(0, 10)
}

function getHistoryDays(now: Date, days: number): string[] {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  start.setUTCDate(start.getUTCDate() - days + 1)

  return Array.from({ length: days }, (_, index) => {
    const day = new Date(start)
    day.setUTCDate(start.getUTCDate() + index)
    return getUtcDayKey(day)
  })
}

type DayCounts = { up: number; down: number }
type DayHistory = Map<string, DayCounts>

function addDayCounts(days: DayHistory, day: string, up: number, down: number): void {
  const counts = days.get(day) ?? { up: 0, down: 0 }
  counts.up += up
  counts.down += down
  days.set(day, counts)
}

function summarizeDayHistory(
  dayKeys: string[],
  dayCounts: DayHistory,
  options: { historyWindow?: number } = {}
) {
  let successfulChecks = 0
  let totalChecks = 0

  const history = dayKeys.map((day) => {
    const counts = dayCounts.get(day)

    if (!counts) {
      return 'unknown' as const
    }

    successfulChecks += counts.up
    totalChecks += counts.up + counts.down

    if (counts.down === 0) {
      return 'up' as const
    }

    return counts.up === 0 ? ('down' as const) : ('degraded' as const)
  })

  // Uptime is always aggregated over the full window, but the shipped history
  // can be capped (per-location records only need the latest bucket).
  const historyWindow = options.historyWindow ?? history.length

  return {
    uptimePercentage:
      totalChecks > 0 ? Math.round((successfulChecks / totalChecks) * 10000) / 100 : null,
    history: history.slice(-historyWindow),
  }
}

function mapPublicLocationLabel(value: string): string {
  const normalized = value.trim()

  if (normalized === 'default' || normalized === 'local') {
    return 'Local'
  }

  if (normalized === 'proxy') {
    return 'Remote proxy'
  }

  if (normalized === 'heartbeat') {
    return 'Heartbeat'
  }

  if (normalized.startsWith('region:')) {
    return normalized.slice('region:'.length) || 'Unknown region'
  }

  return 'Remote'
}

export async function getPublicServiceHistory(
  database: D1Database,
  now = new Date(),
  days = 90
): Promise<Map<string, PublicServiceHistoryRecord>> {
  const dayKeys = getHistoryDays(now, days)
  const cutoff = dayKeys[0]
  const result = (await database
    .prepare(
      `
        SELECT daily_check_rollups.service_id, daily_check_rollups.day,
               daily_check_rollups.location_label, daily_check_rollups.up_count,
               daily_check_rollups.down_count, daily_check_rollups.last_latency_ms,
               daily_check_rollups.latency_sum_ms, daily_check_rollups.latency_count
        FROM daily_check_rollups
        JOIN services ON services.id = daily_check_rollups.service_id
        WHERE services.is_active = 1 AND daily_check_rollups.day >= ?
        ORDER BY daily_check_rollups.day DESC, daily_check_rollups.location_label ASC
      `
    )
    .bind(cutoff)
    .all()) as D1Result<DailyCheckRollupD1Row>

  const grouped = new Map<
    string,
    {
      aggregate: DayHistory
      latencies: Map<string, { sum: number; count: number }>
      locations: Map<string, { days: DayHistory; latencyMs: number | null }>
    }
  >()

  for (const row of result.results ?? []) {
    const serviceHistory = grouped.get(row.service_id) ?? {
      aggregate: new Map<string, DayCounts>(),
      latencies: new Map<string, { sum: number; count: number }>(),
      locations: new Map<string, { days: DayHistory; latencyMs: number | null }>(),
    }
    const locationLabel = row.location_label?.trim() || 'default'
    const location = serviceHistory.locations.get(locationLabel) ?? {
      days: new Map<string, DayCounts>(),
      latencyMs: null,
    }

    addDayCounts(serviceHistory.aggregate, row.day, row.up_count, row.down_count)
    addDayCounts(location.days, row.day, row.up_count, row.down_count)
    if (
      typeof row.latency_count === 'number' &&
      row.latency_count > 0 &&
      typeof row.latency_sum_ms === 'number'
    ) {
      const dayLatency = serviceHistory.latencies.get(row.day) ?? { sum: 0, count: 0 }
      dayLatency.sum += row.latency_sum_ms
      dayLatency.count += row.latency_count
      serviceHistory.latencies.set(row.day, dayLatency)
    } else if (typeof row.last_latency_ms === 'number') {
      const dayLatency = serviceHistory.latencies.get(row.day) ?? { sum: 0, count: 0 }
      dayLatency.sum += row.last_latency_ms
      dayLatency.count += 1
      serviceHistory.latencies.set(row.day, dayLatency)
    }
    if (location.latencyMs === null && row.last_latency_ms !== null) {
      location.latencyMs = row.last_latency_ms
    }
    serviceHistory.locations.set(locationLabel, location)
    grouped.set(row.service_id, serviceHistory)
  }

  return new Map(
    [...grouped.entries()].map(([serviceId, serviceHistory]) => {
      const aggregate = summarizeDayHistory(dayKeys, serviceHistory.aggregate)
      const latencyHistory = dayKeys.map((day) => {
        const entry = serviceHistory.latencies.get(day)
        return entry && entry.count > 0 ? Math.round(entry.sum / entry.count) : null
      })
      const locations = [...serviceHistory.locations.entries()]
        .map(([label, location]) => ({
          label: mapPublicLocationLabel(label),
          // Consumers only render the latest state per location, so shipping
          // the full 90-day window per location would be dead payload weight.
          ...summarizeDayHistory(dayKeys, location.days, { historyWindow: 1 }),
          latencyMs: location.latencyMs,
        }))
        .sort((left, right) => left.label.localeCompare(right.label))

      return [
        serviceId,
        {
          ...aggregate,
          historyDays: dayKeys,
          latencyHistory,
          locations,
        },
      ] as const
    })
  )
}

function mapIncidentStatus(status: string): PublicIncidentRecord['status'] {
  if (status === 'open' || status === 'resolved') {
    return status
  }

  throw new Error(`Unexpected incident status value: ${status}`)
}

function mapIncidentImpact(impact: string): PublicIncidentRecord['impact'] {
  if (impact === 'minor' || impact === 'major') {
    return impact
  }

  throw new Error(`Unexpected incident impact value: ${impact}`)
}

export type MaterializedSnapshotServices = {
  updatedAt: string
  services: unknown[]
}

export async function readMaterializedSnapshotServices(
  database: D1Database
): Promise<MaterializedSnapshotServices | null> {
  const row = (await database
    .prepare('SELECT updated_at, payload_json FROM snapshot_state WHERE id = 1')
    .first()) as { updated_at?: unknown; payload_json?: unknown } | null

  if (
    !row ||
    typeof row.updated_at !== 'string' ||
    typeof row.payload_json !== 'string'
  ) {
    return null
  }

  try {
    const services: unknown = JSON.parse(row.payload_json)

    if (!Array.isArray(services)) {
      return null
    }

    return { updatedAt: row.updated_at, services }
  } catch {
    return null
  }
}

export async function writeMaterializedSnapshotServices(
  database: D1Database,
  updatedAt: string,
  services: unknown[]
): Promise<void> {
  await database
    .prepare(
      `
        INSERT INTO snapshot_state (id, updated_at, payload_json)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `
    )
    .bind(updatedAt, JSON.stringify(services))
    .run()
}

export async function listPublicIncidents(database: D1Database): Promise<PublicIncidentRecord[]> {
  const statement = database.prepare(`
    SELECT
      incidents.id,
      incidents.service_id,
      services.name AS service_name,
      incidents.status,
      incidents.impact,
      incidents.latest_reason,
      incidents.opened_at,
      incidents.resolved_at
    FROM incidents
    JOIN services ON services.id = incidents.service_id
    ORDER BY opened_at DESC
    LIMIT 50
  `)

  const result = (await statement.all()) as D1Result<IncidentD1Row>

  return (result.results ?? []).map((row) => ({
    id: row.id,
    serviceId: row.service_id,
    serviceName: row.service_name,
    status: mapIncidentStatus(row.status),
    impact: mapIncidentImpact(row.impact),
    latestReason: row.latest_reason ?? null,
    openedAt: row.opened_at,
    resolvedAt: row.resolved_at,
  }))
}

export async function getLatestCompletedSchedulerRun(database: D1Database): Promise<SchedulerRunRecord | null> {
  const result = (await database
    .prepare(
      `
        SELECT id, started_at, finished_at, status, services_checked, up_count, down_count, error_message
        FROM scheduler_runs
        WHERE status IN ('succeeded', 'failed')
        ORDER BY finished_at DESC
        LIMIT 1
      `
    )
    .first<SchedulerRunD1Row>())

  if (!result) {
    return null
  }

  if (result.status !== 'succeeded' && result.status !== 'failed') {
    throw new Error(`Unexpected scheduler run status value: ${result.status}`)
  }

  return {
    id: result.id,
    startedAt: result.started_at,
    finishedAt: result.finished_at,
    status: result.status,
    servicesChecked: result.services_checked,
    upCount: result.up_count,
    downCount: result.down_count,
    errorMessage: result.error_message,
  }
}

export type NotificationOutboxHealth = {
  pending: number
  retrying: number
  failed: number
}

export async function getNotificationOutboxHealth(
  database: D1Database
): Promise<NotificationOutboxHealth> {
  const result = (await database
    .prepare(
      `
        SELECT status, COUNT(*) AS count
        FROM notification_outbox
        WHERE status IN ('pending', 'retrying', 'failed')
        GROUP BY status
      `
    )
    .all()) as D1Result<{ status: string; count: number | string }>

  const health: NotificationOutboxHealth = { pending: 0, retrying: 0, failed: 0 }

  for (const row of result.results ?? []) {
    const count = Number(row.count ?? 0)
    if (row.status === 'pending') health.pending = count
    else if (row.status === 'retrying') health.retrying = count
    else if (row.status === 'failed') health.failed = count
  }

  return health
}
