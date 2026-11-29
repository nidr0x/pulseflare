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
  openedAt: string
  resolvedAt: string | null
}

export type SchedulerRunRecord = {
  id: string
  startedAt: string
  finishedAt: string | null
  gitSha: string | null
  status: 'running' | 'succeeded' | 'failed'
  servicesChecked: number
  upCount: number
  downCount: number
  errorMessage: string | null
}

export type PublicHistoryQueryMetrics = { durationMs: number; rowsRead?: number }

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
  unknown_count: number
  last_latency_ms: number | null
}

type DailyServiceRollupD1Row = {
  service_id: string
  day: string
  up_count: number
  down_count: number
  unknown_count: number
}

type D1Result<T> = {
  results?: T[]
  meta?: { rows_read?: number }
}

type IncidentD1Row = {
  id: string
  service_id: string
  service_name: string
  status: string
  impact: string
  opened_at: string
  resolved_at: string | null
}

type SchedulerRunD1Row = {
  id: string
  started_at: string
  finished_at: string | null
  git_sha: string | null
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

  if (currentStatus === 'up' || currentStatus === 'down' || currentStatus === 'unknown') {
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

type DayCounts = { up: number; down: number; unknown: number }
type DayHistory = Map<string, DayCounts>

function addDayCounts(days: DayHistory, day: string, up: number, down: number, unknown = 0): void {
  const counts = days.get(day) ?? { up: 0, down: 0, unknown: 0 }
  counts.up += up
  counts.down += down
  counts.unknown += unknown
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
    const observedChecks = counts.up + counts.down

    if (observedChecks === 0) {
      return 'unknown' as const
    }

    if (counts.down === 0 && counts.unknown === 0) {
      return 'up' as const
    }

    if (counts.down === 0) {
      return 'unknown' as const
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

  if (normalized.startsWith('region:')) {
    return normalized.slice('region:'.length) || 'Unknown region'
  }

  return 'Remote'
}

export async function getPublicServiceHistory(
  database: D1Database,
  now = new Date(),
  days = 90,
  onQueryMetrics?: (metrics: PublicHistoryQueryMetrics) => void
): Promise<Map<string, PublicServiceHistoryRecord>> {
  const dayKeys = getHistoryDays(now, days)
  const cutoff = dayKeys[0]
  const startedAt = performance.now()
  const [locationResult, serviceResult] = await Promise.all([
    database
      .prepare(
      `
        SELECT daily_check_rollups.service_id, daily_check_rollups.day,
               daily_check_rollups.location_label, daily_check_rollups.up_count,
               daily_check_rollups.down_count, daily_check_rollups.last_latency_ms
        FROM daily_check_rollups
        JOIN services ON services.id = daily_check_rollups.service_id
        WHERE services.is_active = 1 AND daily_check_rollups.day >= ?
        ORDER BY daily_check_rollups.day DESC, daily_check_rollups.location_label ASC
      `
      )
      .bind(cutoff)
      .all() as Promise<D1Result<DailyCheckRollupD1Row>>,
    database
      .prepare(
        `
          SELECT daily_service_rollups.service_id, daily_service_rollups.day,
                 daily_service_rollups.up_count, daily_service_rollups.down_count,
                 daily_service_rollups.unknown_count
          FROM daily_service_rollups
          JOIN services ON services.id = daily_service_rollups.service_id
          WHERE services.is_active = 1 AND daily_service_rollups.day >= ?
          ORDER BY daily_service_rollups.day DESC
        `
      )
      .bind(cutoff)
      .all() as Promise<D1Result<DailyServiceRollupD1Row>>,
  ])
  const locationRows = locationResult.results ?? []
  const serviceRows = serviceResult.results ?? []
  const rowsReadValues = [locationResult.meta?.rows_read, serviceResult.meta?.rows_read].filter(
    (value): value is number => typeof value === 'number'
  )
  onQueryMetrics?.({
    durationMs: performance.now() - startedAt,
    ...(rowsReadValues.length > 0 ? { rowsRead: rowsReadValues.reduce((sum, value) => sum + value, 0) } : {}),
  })

  const grouped = new Map<
    string,
    { locations: Map<string, { days: DayHistory; latencyMs: number | null }> }
  >()

  for (const row of locationRows) {
    const serviceHistory = grouped.get(row.service_id) ?? {
      locations: new Map<string, { days: DayHistory; latencyMs: number | null }>(),
    }
    const locationLabel = row.location_label?.trim() || 'default'
    const location = serviceHistory.locations.get(locationLabel) ?? {
      days: new Map<string, DayCounts>(),
      latencyMs: null,
    }

    addDayCounts(location.days, row.day, row.up_count, row.down_count, row.unknown_count ?? 0)
    if (location.latencyMs === null && row.last_latency_ms !== null) {
      location.latencyMs = row.last_latency_ms
    }
    serviceHistory.locations.set(locationLabel, location)
    grouped.set(row.service_id, serviceHistory)
  }

  const serviceHistoryById = new Map<string, DayHistory>()
  for (const row of serviceRows) {
    const serviceHistory = serviceHistoryById.get(row.service_id) ?? new Map<string, DayCounts>()
    addDayCounts(serviceHistory, row.day, row.up_count, row.down_count, row.unknown_count)
    serviceHistoryById.set(row.service_id, serviceHistory)
  }

  return new Map(
    [...grouped.entries()].map(([serviceId, serviceHistory]) => {
      const aggregate = summarizeDayHistory(dayKeys, serviceHistoryById.get(serviceId) ?? new Map())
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
    WITH recent_resolved AS (
      SELECT
        incidents.id,
        incidents.service_id,
        services.name AS service_name,
        incidents.status,
        incidents.impact,
        incidents.opened_at,
        incidents.resolved_at
      FROM incidents
      JOIN services ON services.id = incidents.service_id
      WHERE incidents.status = 'resolved'
      ORDER BY incidents.resolved_at DESC, incidents.id DESC
      LIMIT 50
    ), active_open AS (
      SELECT
        incidents.id,
        incidents.service_id,
        services.name AS service_name,
        incidents.status,
        incidents.impact,
        incidents.opened_at,
        incidents.resolved_at
      FROM incidents
      JOIN services ON services.id = incidents.service_id
      WHERE incidents.status = 'open' AND services.is_active = 1
    )
    SELECT
      public_incidents.id,
      public_incidents.service_id,
      public_incidents.service_name,
      public_incidents.status,
      public_incidents.impact,
      public_incidents.opened_at,
      public_incidents.resolved_at
    FROM (
      SELECT * FROM active_open
      UNION ALL
      SELECT * FROM recent_resolved
    ) AS public_incidents
    ORDER BY public_incidents.opened_at DESC, public_incidents.id DESC
  `)

  const result = (await statement.all()) as D1Result<IncidentD1Row>

  return (result.results ?? []).map((row) => ({
    id: row.id,
    serviceId: row.service_id,
    serviceName: row.service_name,
    status: mapIncidentStatus(row.status),
    impact: mapIncidentImpact(row.impact),
    openedAt: row.opened_at,
    resolvedAt: row.resolved_at,
  }))
}

export async function getLatestCompletedSchedulerRun(database: D1Database): Promise<SchedulerRunRecord | null> {
  const result = (await database
    .prepare(
      `
        SELECT id, started_at, finished_at, git_sha, status, services_checked, up_count, down_count, error_message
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
    gitSha: result.git_sha ?? null,
    status: result.status,
    servicesChecked: result.services_checked,
    upCount: result.up_count,
    downCount: result.down_count,
    errorMessage: result.error_message,
  }
}
