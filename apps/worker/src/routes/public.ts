import type { StatusConfig, StatusService } from '@pulseflare/schema'

import { getWorkerDatabase } from '../config'
import { getRuntimeConfig } from '../install'
import {
  getLatestCompletedSchedulerRun,
  getNotificationOutboxHealth,
  getPublicServiceHistory,
  listPublicIncidents,
  listPublicServiceStatuses,
  readMaterializedSnapshotServices,
  type PublicServiceHistoryRecord,
  type PublicServiceStatusRecord,
} from '../repositories/d1'

export type ServiceState = 'operational' | 'degraded' | 'outage' | 'unknown'
export type PublicMaintenanceStatus = 'scheduled' | 'in_progress' | 'completed'
export type PublicSummaryStatus = 'operational' | 'degraded' | 'unknown'
export type PublicProductPayload = {
  name: string
  description: string
  logo?: string
  icon?: string
  accentColor?: string
  theme?: 'auto' | 'light' | 'dark'
  navigation: Array<{ label: string; href: string }>
}
export type PublicSummaryPayload = {
  status: PublicSummaryStatus
  upCount: number
  downCount: number
  totalCount: number
  checkedAt: string | null
  staleAfterMinutes: number
}
export type PublicServicePayload = {
  id: string
  name: string
  group: string | null
  status: ServiceState
  uptimePercentage: number | null
  latencyMs: number | null
  history: Array<'up' | 'degraded' | 'down' | 'unknown'>
  historyDays: string[]
  latencyHistory: Array<number | null>
  locations: PublicServiceHistoryRecord['locations']
  notes: string
}
export type PublicIncidentPayload = {
  id: string
  title: string
  status: 'open' | 'resolved'
  impact: 'minor' | 'major'
  startedAt: string
  resolvedAt?: string
  summary: string
  services: string[]
}
export type PublicMaintenancePayload = {
  id: string
  title: string
  body: string
  start: string
  end?: string
  status: PublicMaintenanceStatus
  services: string[]
}

const HISTORY_WINDOW_DAYS = 90
const MAINTENANCE_RESPONSE_LIMIT = 10
const RECENT_MAINTENANCE_WINDOW_DAYS = 30
const DEFAULT_STALE_AFTER_MINUTES = 5
// Materialized snapshots are refreshed once per scheduled run; allow several
// missed crons before falling back to live computation.
const MATERIALIZED_SNAPSHOT_MAX_AGE_MS = 10 * 60_000

function publicJson(data: unknown): Response {
  return Response.json(data, {
    headers: {
      'cache-control': 'public, max-age=30, stale-while-revalidate=60',
    },
  })
}

function isSafePublicReference(value: string): boolean {
  const normalized = value.trim()
  if (normalized.startsWith('//') || normalized.startsWith('\\\\')) return false

  try {
    const parsed = new URL(normalized)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return !/^[a-z][a-z\d+.-]*:/i.test(normalized)
  }
}

function buildPublicProduct(config: StatusConfig): PublicProductPayload {
  const brand = config.site.brand
  return {
    name: config.site.name,
    description: config.site.description ?? 'System health and incident reporting',
    ...(brand?.logo && isSafePublicReference(brand.logo) ? { logo: brand.logo } : {}),
    ...(brand?.icon && isSafePublicReference(brand.icon) ? { icon: brand.icon } : {}),
    ...(brand?.accentColor ? { accentColor: brand.accentColor } : {}),
    ...(brand?.theme ? { theme: brand.theme } : {}),
    navigation: (config.site.navigation ?? []).filter((item) => isSafePublicReference(item.href)),
  }
}

function getLatestCheckedAt(records: PublicServiceStatusRecord[]): string | null {
  const timestamps = records
    .map((record) => record.checkedAt)
    .filter((checkedAt): checkedAt is string => Boolean(checkedAt))
    .sort()

  return timestamps.at(-1) ?? null
}

function isStale(checkedAt: string | null | undefined, now: Date, staleAfterMinutes: number): boolean {
  if (!checkedAt) {
    return true
  }

  return now.getTime() - Date.parse(checkedAt) > staleAfterMinutes * 60_000
}

function buildSummaryPayload(
  config: StatusConfig,
  statuses: Map<string, PublicServiceStatusRecord>,
  now: Date,
  degradedCount = 0
) {
  const staleAfterMinutes = config.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES
  const configuredStatuses = config.services
    .map((service) => statuses.get(service.id))
    .filter((record): record is PublicServiceStatusRecord => Boolean(record))
  const records = configuredStatuses.filter((record) => !isStale(record.checkedAt, now, staleAfterMinutes))
  const totalCount = config.services.length
  const upCount = records.filter((record) => record.status === 'up').length
  const downCount = records.filter((record) => record.status === 'down').length
  const status: PublicSummaryStatus =
    totalCount === 0 || records.length !== totalCount
      ? 'unknown'
      : downCount > 0 || degradedCount > 0
        ? 'degraded'
        : upCount === totalCount
          ? 'operational'
          : 'unknown'

  return {
    status,
    upCount,
    downCount,
    totalCount,
    checkedAt: getLatestCheckedAt(configuredStatuses),
    staleAfterMinutes,
  }
}

async function buildResolvedSummary(
  env: unknown,
  config: StatusConfig,
  now: Date
) {
  const database = getWorkerDatabase(env)

  if (!database) {
    return buildSummaryPayload(config, new Map(), now)
  }

  const statuses = await getRuntimeServiceStatuses(env)
  const hasDegradedThreshold = config.services.some(
    (service) => service.degradedThresholdMs !== undefined
  )

  if (!hasDegradedThreshold) {
    return buildSummaryPayload(config, statuses, now)
  }

  const resolved = await resolveFreshMaterializedServices(database, config, now, statuses)
  const services = resolved
    ? resolved.services
    : await buildRuntimeServicesPayload(config, database, now, statuses)
  const summaryStatuses = resolved ? resolved.statuses : statuses
  const degradedCount = countDegradedServices(services)

  return buildSummaryPayload(config, summaryStatuses, now, degradedCount)
}

function countDegradedServices(services: unknown[]): number {
  return services.filter(
    (entry) => entry && typeof entry === 'object' && (entry as { status?: unknown }).status === 'degraded'
  ).length
}

export async function getPublicSummaryData(
  env: unknown,
  now = new Date()
): Promise<{ product: PublicProductPayload; summary: PublicSummaryPayload }> {
  const config = getRuntimeConfig(env)
  return {
    product: buildPublicProduct(config),
    summary: await buildResolvedSummary(env, config, now),
  }
}

export async function handlePublicSummary(env: unknown, now = new Date()): Promise<Response> {
  const { summary } = await getPublicSummaryData(env, now)

  return publicJson(summary)
}

function mapServiceState(status: PublicServiceStatusRecord['status'] | undefined): ServiceState {
  if (status === 'up') {
    return 'operational'
  }

  if (status === 'down') {
    return 'outage'
  }

  return 'unknown'
}

function getServiceNotes(
  service: StatusService,
  status: ServiceState,
  checkedAt: string | null | undefined,
  stale: boolean
): string {
  if (!checkedAt) {
    return 'Waiting for first check'
  }

  if (stale) {
    return `Status data is stale; last checked ${checkedAt}`
  }

  if (status === 'unknown') {
    return 'Waiting for a valid check result'
  }

  return `Last checked ${checkedAt}`
}

function getMedianLatency(locations: PublicServiceHistoryRecord['locations']): number | null {
  const values = locations
    .map((location) => location.latencyMs)
    .filter((value): value is number => typeof value === 'number')
    .sort((left, right) => left - right)

  if (values.length === 0) {
    return null
  }

  const middle = Math.floor(values.length / 2)
  return values.length % 2 === 1
    ? values[middle]
    : Math.round((values[middle - 1] + values[middle]) / 2)
}

function getHistoryDays(now: Date, days: number): string[] {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  start.setUTCDate(start.getUTCDate() - days + 1)
  return Array.from({ length: days }, (_, index) => {
    const day = new Date(start)
    day.setUTCDate(start.getUTCDate() + index)
    return day.toISOString().slice(0, 10)
  })
}

function applyDegradedLatencyThreshold(
  service: StatusService,
  status: ServiceState,
  latencyMs: number | null
): ServiceState {
  if (
    status === 'operational' &&
    service.degradedThresholdMs !== undefined &&
    latencyMs !== null &&
    latencyMs >= service.degradedThresholdMs
  ) {
    return 'degraded'
  }

  return status
}

function buildServicePayload(
  service: StatusService,
  statusRecord: PublicServiceStatusRecord | undefined,
  historyRecord: PublicServiceHistoryRecord | undefined,
  now: Date,
  staleAfterMinutes: number
): PublicServicePayload {
  const stale = isStale(statusRecord?.checkedAt, now, staleAfterMinutes)
  const latencyMs = getMedianLatency(historyRecord?.locations ?? [])
  const status = applyDegradedLatencyThreshold(
    service,
    stale ? 'unknown' : mapServiceState(statusRecord?.status),
    latencyMs
  )

  return {
    id: service.id,
    name: service.name,
    group: service.group ?? null,
    status,
    uptimePercentage: historyRecord?.uptimePercentage ?? null,
    latencyMs,
    history: historyRecord?.history ?? Array.from({ length: HISTORY_WINDOW_DAYS }, () => 'unknown' as const),
    historyDays: historyRecord?.historyDays ?? getHistoryDays(now, HISTORY_WINDOW_DAYS),
    latencyHistory:
      historyRecord?.latencyHistory ?? Array.from({ length: HISTORY_WINDOW_DAYS }, () => null),
    locations: historyRecord?.locations ?? [],
    notes: getServiceNotes(service, status, statusRecord?.checkedAt, stale),
  }
}

async function getRuntimeServiceStatuses(env: unknown): Promise<Map<string, PublicServiceStatusRecord>> {
  const database = getWorkerDatabase(env)

  if (!database) {
    return new Map()
  }

  const records = await listPublicServiceStatuses(database)
  return new Map(records.map((record) => [record.id, record]))
}

/**
 * Builds the services slice of the public payloads from raw repository data.
 * Shared by the routes (live fallback) and the scheduler, which materializes
 * the exact same payload into `snapshot_state` after each completed run.
 */
export async function buildRuntimeServicesPayload(
  config: StatusConfig,
  database: D1Database,
  now: Date,
  preloadedStatuses?: Map<string, PublicServiceStatusRecord>
): Promise<PublicServicePayload[]> {
  const [statusRecords, history] = await Promise.all([
    preloadedStatuses
      ? Promise.resolve<PublicServiceStatusRecord[] | null>(null)
      : listPublicServiceStatuses(database),
    getPublicServiceHistory(database, now, HISTORY_WINDOW_DAYS),
  ])
  const statuses =
    preloadedStatuses ?? new Map((statusRecords ?? []).map((record) => [record.id, record]))
  const staleAfterMinutes = config.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES

  return config.services.map((service) =>
    buildServicePayload(service, statuses.get(service.id), history.get(service.id), now, staleAfterMinutes)
  )
}

async function buildServicesPayload(env: unknown, now: Date): Promise<PublicServicePayload[]> {
  const config = getRuntimeConfig(env)
  const database = getWorkerDatabase(env)

  if (!database) {
    const staleAfterMinutes = config.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES
    return config.services.map((service) =>
      buildServicePayload(service, undefined, undefined, now, staleAfterMinutes)
    )
  }

  return buildRuntimeServicesPayload(config, database, now)
}

/**
 * Returns the materialized payload filtered and ordered by the current config
 * (`ghost` services removed after config changes). Returns null when the
 * materialized data cannot fully cover the config, signaling a live fallback.
 */
function resolveMaterializedServices(
  materializedServices: unknown[],
  config: StatusConfig,
  statuses: Map<string, PublicServiceStatusRecord>,
  snapshotUpdatedAt: string,
  now: Date
): { services: PublicServicePayload[]; statuses: Map<string, PublicServiceStatusRecord> } | null {
  const byId = new Map<string, Record<string, unknown>>()

  for (const entry of materializedServices) {
    if (entry && typeof entry === 'object' && 'id' in entry) {
      const id = (entry as { id: unknown }).id

      if (typeof id === 'string') {
        byId.set(id, entry as Record<string, unknown>)
      }
    }
  }

  if (!config.services.every((service) => byId.has(service.id))) {
    return null
  }

  const staleAfterMinutes = config.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES
  const resolvedStatuses = new Map(statuses)
  const services = config.services.map((service) => {
    const materialized = byId.get(service.id) as Record<string, unknown>
    const currentStatus = statuses.get(service.id)
    const statusRecord = currentStatus?.checkedAt
      ? currentStatus
      : {
          id: service.id,
          name: service.name,
          group: service.group ?? null,
          status:
            materialized.status === 'operational'
              ? ('up' as const)
              : materialized.status === 'outage'
                ? ('down' as const)
                : ('unknown' as const),
          checkedAt: snapshotUpdatedAt,
        }
    resolvedStatuses.set(service.id, statusRecord)

    const stale = isStale(statusRecord.checkedAt, now, staleAfterMinutes)
    const latencyMs =
      typeof materialized.latencyMs === 'number' ? materialized.latencyMs : null
    const status = applyDegradedLatencyThreshold(
      service,
      stale ? 'unknown' : mapServiceState(statusRecord.status),
      latencyMs
    )

    return {
      ...materialized,
      name: service.name,
      group: service.group ?? null,
      status,
      notes: getServiceNotes(service, status, statusRecord.checkedAt, stale),
    } as PublicServicePayload
  })

  return { services, statuses: resolvedStatuses }
}

function isMaterializedSnapshotFresh(updatedAt: string, now: Date): boolean {
  const updatedAtMs = Date.parse(updatedAt)
  const ageMs = now.getTime() - updatedAtMs
  return (
    Number.isFinite(updatedAtMs) &&
    Number.isFinite(now.getTime()) &&
    ageMs >= 0 &&
    ageMs <= MATERIALIZED_SNAPSHOT_MAX_AGE_MS &&
    new Date(updatedAtMs).toISOString().slice(0, 10) === now.toISOString().slice(0, 10)
  )
}

async function resolveFreshMaterializedServices(
  database: D1Database,
  config: StatusConfig,
  now: Date,
  statuses?: Map<string, PublicServiceStatusRecord>
) {
  const materialized = await readMaterializedSnapshotServices(database)
  if (!materialized || !isMaterializedSnapshotFresh(materialized.updatedAt, now)) return null

  const currentStatuses =
    statuses ??
    new Map((await listPublicServiceStatuses(database)).map((record) => [record.id, record] as const))

  return resolveMaterializedServices(
    materialized.services,
    config,
    currentStatuses,
    materialized.updatedAt,
    now
  )
}

export async function getPublicServicesData(
  env: unknown,
  now = new Date()
): Promise<PublicServicePayload[]> {
  const config = getRuntimeConfig(env)
  const database = getWorkerDatabase(env)
  const resolved = database
    ? await resolveFreshMaterializedServices(database, config, now)
    : null

  return resolved?.services ?? (await buildServicesPayload(env, now))
}

export async function handlePublicServices(env: unknown, now = new Date()): Promise<Response> {
  return publicJson({ services: await getPublicServicesData(env, now) })
}

function sanitizePublicReason(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }

  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > 0 ? normalized.slice(0, 240) : null
}

function buildIncidentPayload(
  incidents: Awaited<ReturnType<typeof listPublicIncidents>>,
  config?: StatusConfig
): PublicIncidentPayload[] {
  return incidents.map((incident) => {
    const resolved = incident.status === 'resolved'
    const serviceConfig = config?.services.find((service) => service.id === incident.serviceId)
    const exposeReason =
      serviceConfig?.exposeIncidentReason ?? config?.exposeIncidentReason ?? false
    const sanitizedReason = exposeReason ? sanitizePublicReason(incident.latestReason) : null

    return {
      id: incident.id,
      title: resolved ? `${incident.serviceName} recovered` : `${incident.serviceName} incident`,
      status: resolved ? 'resolved' : 'open',
      impact: incident.impact,
      startedAt: incident.openedAt,
      resolvedAt: incident.resolvedAt ?? undefined,
      summary: resolved
        ? `${incident.serviceName} has recovered.`
        : (sanitizedReason ?? `${incident.serviceName} is experiencing an issue.`),
      services: [incident.serviceId],
    }
  })
}

export async function getPublicIncidentsData(
  env: unknown,
  now = new Date()
): Promise<{
  product: PublicProductPayload
  services: Array<{ id: string; name: string }>
  incidents: PublicIncidentPayload[]
  maintenance: PublicMaintenancePayload[]
}> {
  const config = getRuntimeConfig(env)
  const database = getWorkerDatabase(env)
  const [incidents, maintenance] = await Promise.all([
    database ? listPublicIncidents(database) : Promise.resolve([]),
    Promise.resolve(buildMaintenancePayload(config, now)),
  ])

  return {
    product: buildPublicProduct(config),
    services: config.services.map(({ id, name }) => ({ id, name })),
    incidents: buildIncidentPayload(incidents, config),
    maintenance,
  }
}

export async function handlePublicIncidents(env: unknown, now = new Date()): Promise<Response> {
  return publicJson(await getPublicIncidentsData(env, now))
}

function getPublicMaintenanceStatus(
  start: string,
  end: string | undefined,
  nowMs: number
): PublicMaintenanceStatus {
  const startMs = Date.parse(start)
  const endMs = end ? Date.parse(end) : undefined

  if (startMs > nowMs) {
    return 'scheduled'
  }

  if (endMs === undefined || endMs > nowMs) {
    return 'in_progress'
  }

  return 'completed'
}

function getEffectivePastTimestamp(start: string, end: string | undefined): number {
  return Date.parse(end ?? start)
}

function buildMaintenancePayload(config: StatusConfig, now: Date): PublicMaintenancePayload[] {
  const validServiceIds = new Set(config.services.map((service) => service.id))
  const nowMs = now.getTime()
  const recentCutoffMs = nowMs - RECENT_MAINTENANCE_WINDOW_DAYS * 24 * 60 * 60 * 1000

  const normalizedEntries = config.maintenances
    .filter((entry) => (entry.services ?? []).every((serviceId) => validServiceIds.has(serviceId)))
    .map((entry) => ({
      id: entry.id,
      title: entry.title,
      body: entry.body,
      start: entry.start,
      end: entry.end,
      status: getPublicMaintenanceStatus(entry.start, entry.end, nowMs),
      services: entry.services ?? [],
    }))

  const activeAndUpcoming = normalizedEntries
    .filter((entry) => entry.status !== 'completed')
    .sort((left, right) => Date.parse(left.start) - Date.parse(right.start))

  const recentCompleted = normalizedEntries
    .filter((entry) => entry.status === 'completed')
    .filter((entry) => getEffectivePastTimestamp(entry.start, entry.end) >= recentCutoffMs)
    .sort(
      (left, right) =>
        getEffectivePastTimestamp(right.start, right.end) - getEffectivePastTimestamp(left.start, left.end)
    )

  return [...activeAndUpcoming, ...recentCompleted].slice(0, MAINTENANCE_RESPONSE_LIMIT)
}

export function getPublicMaintenanceData(
  env: unknown,
  now = new Date()
): PublicMaintenancePayload[] {
  return buildMaintenancePayload(getRuntimeConfig(env), now)
}

export async function handlePublicMaintenance(env: unknown, now = new Date()): Promise<Response> {
  return publicJson({ maintenance: getPublicMaintenanceData(env, now) })
}

export async function getPublicSnapshotData(
  env: unknown,
  now = new Date()
): Promise<{
  product: PublicProductPayload
  summary: PublicSummaryPayload
  services: PublicServicePayload[]
  incidents: PublicIncidentPayload[]
  maintenance: PublicMaintenancePayload[]
}> {
  const config = getRuntimeConfig(env)
  const database = getWorkerDatabase(env)

  if (!database) {
    const statuses = new Map<string, PublicServiceStatusRecord>()
    const services = await buildServicesPayload(env, now)

    return {
      product: buildPublicProduct(config),
      summary: buildSummaryPayload(config, statuses, now),
      services,
      incidents: [],
      maintenance: buildMaintenancePayload(config, now),
    }
  }

  // Prefer the scheduler-materialized services payload: it avoids rescanning
  // 90 days of rollups on every cold cache miss while reading status, snapshot,
  // and incidents in parallel.
  const [statuses, materialized, incidents] = await Promise.all([
    getRuntimeServiceStatuses(env),
    readMaterializedSnapshotServices(database),
    listPublicIncidents(database),
  ])

  const resolved =
    materialized && isMaterializedSnapshotFresh(materialized.updatedAt, now)
      ? resolveMaterializedServices(materialized.services, config, statuses, materialized.updatedAt, now)
      : null

  const services = resolved
    ? resolved.services
    : await buildRuntimeServicesPayload(config, database, now, statuses)
  const summaryStatuses = resolved ? resolved.statuses : statuses
  const degradedCount = countDegradedServices(services)

  return {
    product: buildPublicProduct(config),
    summary: buildSummaryPayload(config, summaryStatuses, now, degradedCount),
    services,
    incidents: buildIncidentPayload(incidents, config),
    maintenance: buildMaintenancePayload(config, now),
  }
}

export async function handlePublicSnapshot(env: unknown, now = new Date()): Promise<Response> {
  return publicJson(await getPublicSnapshotData(env, now))
}

export async function getHealthData(
  env: unknown,
  now = new Date()
): Promise<{ statusCode: 200 | 503; body: Record<string, unknown> }> {
  const database = getWorkerDatabase(env)

  if (!database) {
    return {
      statusCode: 503,
      body: {
        status: 'unknown',
        lastRun: null,
        diagnostics: {
          databaseBound: false,
          hint: 'Missing PULSEFLARE_D1 binding. Configure D1 in wrangler.toml.',
        },
      },
    }
  }

  let lastRun: Awaited<ReturnType<typeof getLatestCompletedSchedulerRun>>
  let notifications: Awaited<ReturnType<typeof getNotificationOutboxHealth>>
  try {
    ;[lastRun, notifications] = await Promise.all([
      getLatestCompletedSchedulerRun(database),
      getNotificationOutboxHealth(database),
    ])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const missingSchema = /no such table/i.test(message)
    return {
      statusCode: 503,
      body: {
        status: 'degraded',
        lastRun: null,
        diagnostics: {
          databaseBound: true,
          migrationsApplied: !missingSchema,
          hint: missingSchema
            ? 'Run wrangler d1 migrations apply pulseflare_d1 --remote --config apps/worker/wrangler.toml'
            : message,
        },
      },
    }
  }

  const staleAfterMinutes = getRuntimeConfig(env).staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES
  const healthy =
    lastRun?.status === 'succeeded' &&
    Boolean(lastRun.finishedAt) &&
    now.getTime() - Date.parse(lastRun.finishedAt as string) <= staleAfterMinutes * 60_000

  return {
    statusCode: healthy ? 200 : 503,
    body: {
      status: healthy ? 'ok' : 'degraded',
      lastRun: lastRun
        ? {
            id: lastRun.id,
            status: lastRun.status,
            startedAt: lastRun.startedAt,
            finishedAt: lastRun.finishedAt,
            servicesChecked: lastRun.servicesChecked,
          }
        : null,
      notifications,
      ...(lastRun
        ? {}
        : {
            diagnostics: {
              databaseBound: true,
              migrationsApplied: true,
              firstRunCompleted: false,
              hint: 'Waiting for first scheduled cron run or POST /api/install/bootstrap.',
            },
          }),
    },
  }
}

export async function handleHealth(env: unknown, now = new Date()): Promise<Response> {
  // Health must always reflect the latest scheduler state, so browsers and
  // intermediaries are told never to cache it.
  const { statusCode, body } = await getHealthData(env, now)
  return Response.json(body, {
    status: statusCode,
    headers: { 'cache-control': 'no-store' },
  })
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export async function handlePublicFeed(env: unknown, now = new Date()): Promise<Response> {
  const config = getRuntimeConfig(env)
  const database = getWorkerDatabase(env)
  const [incidents, maintenance] = await Promise.all([
    database ? listPublicIncidents(database) : Promise.resolve([]),
    Promise.resolve(buildMaintenancePayload(config, now)),
  ])

  const siteUrl = config.site.url && isSafePublicReference(config.site.url) ? config.site.url : undefined
  const feedId = siteUrl ?? 'urn:pulseflare:status'
  const incidentEntries = buildIncidentPayload(incidents, config).map((incident) => ({
    id: `urn:pulseflare:incident:${incident.id}`,
    title: `[${incident.status.toUpperCase()}] ${incident.title}`,
    updated: incident.resolvedAt ?? incident.startedAt,
    summary: incident.summary,
  }))
  const maintenanceEntries = maintenance.map((entry) => ({
    id: `urn:pulseflare:maintenance:${entry.id}`,
    title: `[MAINTENANCE:${entry.status.toUpperCase()}] ${entry.title}`,
    updated: entry.status === 'completed' ? (entry.end ?? entry.start) : entry.start,
    summary: entry.body,
  }))
  const entries = [...incidentEntries, ...maintenanceEntries].sort(
    (left, right) => Date.parse(right.updated) - Date.parse(left.updated)
  )
  const updatedAt = entries[0]?.updated ?? now.toISOString()

  const entryXml = entries
    .map(
      (entry) =>
        `  <entry>\n` +
        `    <id>${escapeXml(entry.id)}</id>\n` +
        `    <title>${escapeXml(entry.title)}</title>\n` +
        `    <updated>${escapeXml(entry.updated)}</updated>\n` +
        (siteUrl ? `    <link href="${escapeXml(siteUrl)}" />\n` : '') +
        `    <summary>${escapeXml(entry.summary)}</summary>\n` +
        `  </entry>`
    )
    .join('\n')

  const xml =
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<feed xmlns="http://www.w3.org/2005/Atom">\n` +
    `  <id>${escapeXml(feedId)}</id>\n` +
    `  <title>${escapeXml(config.site.name)} Status</title>\n` +
    `  <updated>${escapeXml(updatedAt)}</updated>\n` +
    (siteUrl ? `  <link href="${escapeXml(siteUrl)}" />\n` : '') +
    (entryXml ? `${entryXml}\n` : '') +
    `</feed>\n`

  return new Response(xml, {
    headers: {
      'content-type': 'application/atom+xml; charset=utf-8',
      'cache-control': 'public, max-age=60, stale-while-revalidate=120',
    },
  })
}

const BADGE_STYLE: Record<ServiceState, { label: string; color: string }> = {
  operational: { label: 'operational', color: '#16a34a' },
  degraded: { label: 'degraded', color: '#d97706' },
  outage: { label: 'outage', color: '#dc2626' },
  unknown: { label: 'unknown', color: '#64748b' },
}

function renderStatusBadgeSvg(label: string, state: ServiceState): string {
  const badge = BADGE_STYLE[state]
  const leftWidth = Math.max(60, label.length * 7 + 16)
  const rightWidth = Math.max(70, badge.label.length * 7 + 16)
  const totalWidth = leftWidth + rightWidth

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapeXml(label)}: ${badge.label}">` +
    `<rect width="${leftWidth}" height="20" fill="#1e293b" rx="3" />` +
    `<rect x="${leftWidth}" width="${rightWidth}" height="20" fill="${badge.color}" rx="3" />` +
    `<rect x="${leftWidth}" width="4" height="20" fill="${badge.color}" />` +
    `<g fill="#ffffff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">` +
    `<text x="${Math.round(leftWidth / 2)}" y="14">${escapeXml(label)}</text>` +
    `<text x="${leftWidth + Math.round(rightWidth / 2)}" y="14">${badge.label}</text>` +
    `</g></svg>`
  )
}

export async function handlePublicGlobalBadge(env: unknown, now = new Date()): Promise<Response> {
  const config = getRuntimeConfig(env)
  const summary = await buildResolvedSummary(env, config, now)
  const svg = renderStatusBadgeSvg(config.site.name, summary.status)

  return new Response(svg, {
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=60, stale-while-revalidate=120',
    },
  })
}

export async function handlePublicBadge(
  env: unknown,
  serviceId: string,
  now = new Date()
): Promise<Response> {
  const config = getRuntimeConfig(env)
  const service = config.services.find((entry) => entry.id === serviceId)

  if (!service) {
    return Response.json({ error: 'Not Found' }, { status: 404 })
  }

  const database = getWorkerDatabase(env)
  const resolved = database
    ? await resolveFreshMaterializedServices(database, config, now)
    : null
  const services = (resolved?.services ?? (await buildServicesPayload(env, now))) as Array<{
    id?: string
    status?: ServiceState
  }>
  const match = services.find((entry) => entry.id === serviceId)
  const state: ServiceState = match?.status ?? 'unknown'
  const svg = renderStatusBadgeSvg(service.name, state)

  return new Response(svg, {
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=60, stale-while-revalidate=120',
    },
  })
}
