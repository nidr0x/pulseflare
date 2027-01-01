import type {
  StatusConfig,
  StatusDiscordNotificationProvider,
  StatusNotificationImpact,
  StatusNotificationProvider,
  StatusNtfyNotificationProvider,
  StatusSlackNotificationProvider,
  StatusTelegramNotificationProvider,
  StatusWebhookNotificationProvider,
} from '@pulseflare/schema'

import type { IncidentMutation } from './incident-engine'
import { emitObservabilityEvent, getObservabilityError, type ObservabilityLogger } from '../observability'

export type NotificationDispatch = {
  providerId: string
  event: 'incident_opened' | 'incident_resolved'
}

type NotificationEvent = NotificationDispatch['event']

type NotificationPayload = {
  event: NotificationEvent
  incidentId: string
  serviceId: string
  serviceName?: string
  impact?: 'minor' | 'major'
  siteUrl?: string
  durationMs?: number
  reason: string | null
  occurredAt: string
  status: 'open' | 'resolved'
}

type NotificationOutboxRow = {
  id: string
  provider_id: string
  event: NotificationEvent
  incident_id: string
  service_id: string
  payload_json: string
  attempts: number
}

const MAX_NOTIFICATION_ATTEMPTS = 5
const NOTIFICATION_BATCH_SIZE = 20
const NOTIFICATION_CLAIM_MS = 2 * 60_000
const NOTIFICATION_CONCURRENCY = 4
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000
const MAX_RETRY_DELAY_MS = 60 * 60_000

class NotificationDeliveryError extends Error {
  readonly retryAfterMs?: number
  readonly permanent: boolean

  constructor(message: string, retryAfterMs?: number, permanent = false) {
    super(message)
    this.name = 'NotificationDeliveryError'
    this.retryAfterMs = retryAfterMs
    this.permanent = permanent
  }
}

function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number): number | undefined {
  if (!headerValue) {
    return undefined
  }

  const trimmed = headerValue.trim()
  if (!trimmed) {
    return undefined
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? Math.min(MAX_RETRY_DELAY_MS, Math.max(0, seconds * 1000)) : undefined
  }

  const targetMs = Date.parse(trimmed)
  if (!Number.isFinite(targetMs)) {
    return undefined
  }

  return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, targetMs - nowMs))
}

function matchesMinImpact(
  provider: StatusNotificationProvider,
  serviceImpact: StatusNotificationImpact
): boolean {
  if (provider.minImpact === 'major') {
    return serviceImpact === 'major'
  }

  return true
}

export function buildNotificationDispatches(
  mutation: IncidentMutation,
  providers: StatusNotificationProvider[],
  serviceImpact: StatusNotificationImpact = 'minor'
): NotificationDispatch[] {
  if (mutation.action === 'noop') {
    return []
  }

  const event = mutation.action === 'open' ? 'incident_opened' : 'incident_resolved'

  return providers
    .filter((provider) => matchesMinImpact(provider, serviceImpact))
    .map((provider) => ({
      providerId: provider.id,
      event,
    }))
}

type NotificationPayloadContext = {
  event: NotificationDispatch['event']
  serviceId: string
  serviceName: string
  impact?: 'minor' | 'major'
  siteUrl?: string
  durationMs?: number
  status: 'up' | 'down'
  reason: string | null
  checkedAt: string
}

function interpolateTemplateValue(value: unknown, context: NotificationPayloadContext): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll('$EVENT', context.event)
      .replaceAll('$SERVICE_ID', context.serviceId)
      .replaceAll('$SERVICE_NAME', context.serviceName)
      .replaceAll('$IMPACT', context.impact ?? '')
      .replaceAll('$SITE_URL', context.siteUrl ?? '')
      .replaceAll('$DURATION_MS', context.durationMs !== undefined ? String(context.durationMs) : '')
      .replaceAll('$STATUS', context.status)
      .replaceAll('$REASON', context.reason ?? '')
      .replaceAll('$CHECKED_AT', context.checkedAt)
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolateTemplateValue(item, context))
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolateTemplateValue(item, context)])
    )
  }

  return value
}

function buildProviderBody(
  provider: StatusWebhookNotificationProvider,
  context: NotificationPayloadContext
): Record<string, unknown> {
  if (provider.bodyTemplate) {
    return interpolateTemplateValue(provider.bodyTemplate, context) as Record<string, unknown>
  }

  return {
    event: context.event,
    serviceId: context.serviceId,
    serviceName: context.serviceName,
    ...(context.impact ? { impact: context.impact } : {}),
    ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
    ...(context.durationMs !== undefined ? { durationMs: context.durationMs } : {}),
    status: context.status,
    reason: context.reason,
    checkedAt: context.checkedAt,
  }
}

function getNotificationPayloadContext(payload: NotificationPayload): NotificationPayloadContext {
  return {
    event: payload.event,
    serviceId: payload.serviceId,
    serviceName: payload.serviceName ?? payload.serviceId,
    ...(payload.impact ? { impact: payload.impact } : {}),
    ...(payload.siteUrl ? { siteUrl: payload.siteUrl } : {}),
    ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
    status: payload.status === 'open' ? 'down' : 'up',
    reason: payload.reason,
    checkedAt: payload.occurredAt,
  }
}

function appendWebhookQueryParams(url: URL, body: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
}

export async function dispatchNotification(
  provider: StatusNotificationProvider,
  context: NotificationPayloadContext,
  fetcher: typeof fetch = globalThis.fetch,
  secrets: Record<string, string> = {}
): Promise<void> {
  const payload: NotificationPayload = {
    event: context.event,
    incidentId: '',
    serviceId: context.serviceId,
    serviceName: context.serviceName,
    reason: context.reason,
    occurredAt: context.checkedAt,
    status: context.status === 'down' ? 'open' : 'resolved',
  }

  await deliverNotification(provider, payload, fetcher, secrets)
}
export function prepareNotificationDispatches(
  database: D1Database,
  config: StatusConfig,
  input: {
    mutation: IncidentMutation
    incidentId: string
    serviceId: string
    serviceName?: string
    occurredAt: string
    openedAt?: string
  }
): D1PreparedStatement[] {
  const serviceImpact =
    config.services.find((service) => service.id === input.serviceId)?.impact ?? 'minor'
  const dispatches = buildNotificationDispatches(
    input.mutation,
    config.notifications.providers,
    serviceImpact
  )

  if (dispatches.length === 0) {
    return []
  }

  const serviceConfig = config.services.find((service) => service.id === input.serviceId)
  const impact = serviceConfig?.impact ?? 'minor'
  const siteUrl = config.site.url
  const durationMs =
    input.mutation.action === 'resolve' && input.openedAt
      ? Math.max(0, Date.parse(input.occurredAt) - Date.parse(input.openedAt))
      : undefined
  const status = input.mutation.action === 'open' ? 'open' : 'resolved'
  // The notification grace period is enforced upstream when the scheduler gates
  // incident opening; once an incident is open, the dispatch is immediately due
  // so a short outage that is publicly visible is never silently unnotified.
  const nextAttemptAt = new Date(Date.parse(input.occurredAt)).toISOString()
  const payload: NotificationPayload = {
    event: dispatches[0].event,
    incidentId: input.mutation.action === 'open' ? '' : input.incidentId,
    serviceId: input.serviceId,
    serviceName: input.serviceName ?? input.serviceId,
    impact,
    ...(siteUrl ? { siteUrl } : {}),
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
    reason: input.mutation.latestReason,
    occurredAt: input.occurredAt,
    status,
  }

  return dispatches.map((dispatch) => {
    const statement =
      input.mutation.action === 'open'
        ? database.prepare(
            `
              INSERT INTO notification_outbox (
                id, provider_id, event, incident_id, service_id, payload_json,
                status, attempts, next_attempt_at, last_error, created_at
              )
              SELECT ?, ?, ?, incidents.id, ?, json_set(json(?), '$.incidentId', incidents.id),
                     'pending', 0, ?, NULL, ?
              FROM incidents
              WHERE incidents.service_id = ? AND incidents.status = 'open'
              ON CONFLICT DO NOTHING
            `
          )
            .bind(
              crypto.randomUUID(),
              dispatch.providerId,
              dispatch.event,
              input.serviceId,
              JSON.stringify({ ...payload, event: dispatch.event }),
              nextAttemptAt,
              input.occurredAt,
              input.serviceId
            )
        : database
            .prepare(
              `
                INSERT INTO notification_outbox (
                  id, provider_id, event, incident_id, service_id, payload_json,
                  status, attempts, next_attempt_at, last_error, created_at
                )
                SELECT ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?
                WHERE EXISTS (
                  SELECT 1
                  FROM notification_outbox
                  WHERE incident_id = ? AND provider_id = ? AND event = 'incident_opened'
                )
                ON CONFLICT DO NOTHING
              `
            )
            .bind(
              crypto.randomUUID(),
              dispatch.providerId,
              dispatch.event,
              input.incidentId,
              input.serviceId,
              JSON.stringify({ ...payload, event: dispatch.event }),
              nextAttemptAt,
              input.occurredAt,
              input.incidentId,
              dispatch.providerId
            )

    return statement
  })
}

export async function enqueueNotificationDispatches(
  database: D1Database,
  config: StatusConfig,
  input: {
    mutation: IncidentMutation
    incidentId: string
    serviceId: string
    serviceName?: string
    occurredAt: string
    openedAt?: string
  }
): Promise<void> {
  const statements = prepareNotificationDispatches(database, config, input)

  if (statements.length > 0) {
    await database.batch(statements)
  }
}

export function prepareCancelPendingIncidentNotifications(
  database: D1Database,
  incidentId: string
): D1PreparedStatement {
  return database
    .prepare(
      `
        UPDATE notification_outbox
        SET status = 'failed', last_error = 'Incident resolved during notification grace period',
            claimed_by = NULL, claimed_until = NULL
        WHERE incident_id = ? AND event = 'incident_opened' AND status IN ('pending', 'retrying')
      `
    )
    .bind(incidentId)
}

export async function cancelPendingIncidentNotifications(
  database: D1Database,
  incidentId: string
): Promise<void> {
  await prepareCancelPendingIncidentNotifications(database, incidentId).run()
}

function getProvider(providers: StatusNotificationProvider[], providerId: string): StatusNotificationProvider | undefined {
  return providers.find((provider) => provider.id === providerId)
}

function getWebhookBody(provider: StatusWebhookNotificationProvider, payload: NotificationPayload): string | undefined {
  if (provider.method === 'GET') {
    return undefined
  }

  if (!provider.bodyTemplate) {
    return JSON.stringify(payload)
  }

  return JSON.stringify(buildProviderBody(provider, getNotificationPayloadContext(payload)))
}

function resolveNotificationSecret(
  secretName: string,
  secrets: Record<string, string>
): string {
  const secret = secrets[secretName]

  if (!secret) {
    throw new Error(`Missing notification secret: ${secretName}`)
  }

  return secret
}

function formatIncidentTitle(context: NotificationPayloadContext): string {
  return context.event === 'incident_opened'
    ? `[DOWN] ${context.serviceName}`
    : `[RESOLVED] ${context.serviceName}`
}

function formatIncidentSummary(context: NotificationPayloadContext): string {
  const detail = context.reason?.trim()
    ? context.reason.trim()
    : context.event === 'incident_opened'
      ? 'Service is unreachable'
      : 'Service recovered'

  return `${formatIncidentTitle(context)}\n${detail}\nChecked at: ${context.checkedAt}`
}

async function assertOkResponse(
  response: Response,
  errorPrefix: string,
  nowMs = Date.now()
): Promise<void> {
  try {
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after'), nowMs)
      const permanent =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      throw new NotificationDeliveryError(`${errorPrefix} ${response.status}`, retryAfterMs, permanent)
    }
  } finally {
    await response.body?.cancel().catch(() => undefined)
  }
}

const NTFY_PRIORITY_MAP = {
  min: 1,
  low: 2,
  default: 3,
  high: 4,
  urgent: 5,
} as const

async function deliverDiscordNotification(
  provider: StatusDiscordNotificationProvider,
  context: NotificationPayloadContext,
  fetcher: typeof fetch,
  secrets: Record<string, string>
): Promise<void> {
  const webhookUrl = provider.secretName
    ? resolveNotificationSecret(provider.secretName, secrets)
    : provider.webhookUrl

  if (!webhookUrl) {
    throw new Error(`Missing Discord webhook URL for provider ${provider.id}`)
  }

  const isOpen = context.event === 'incident_opened'
  const body: Record<string, unknown> = {
    embeds: [
      {
        title: formatIncidentTitle(context),
        description: context.reason ?? (isOpen ? 'Service is unreachable' : 'Service recovered'),
        color: isOpen ? 0xdc2626 : 0x16a34a,
        timestamp: context.checkedAt,
        fields: [
          { name: 'Service', value: context.serviceName, inline: true },
          { name: 'Status', value: isOpen ? 'Down' : 'Operational', inline: true },
        ],
      },
    ],
  }

  if (provider.username) {
    body.username = provider.username
  }

  if (provider.avatarUrl) {
    body.avatar_url = provider.avatarUrl
  }

  const response = await fetcher(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  })

  await assertOkResponse(response, 'Discord webhook returned HTTP')
}

async function deliverSlackNotification(
  provider: StatusSlackNotificationProvider,
  context: NotificationPayloadContext,
  fetcher: typeof fetch,
  secrets: Record<string, string>
): Promise<void> {
  const webhookUrl = provider.secretName
    ? resolveNotificationSecret(provider.secretName, secrets)
    : provider.webhookUrl

  if (!webhookUrl) {
    throw new Error(`Missing Slack webhook URL for provider ${provider.id}`)
  }

  const isOpen = context.event === 'incident_opened'
  const body: Record<string, unknown> = {
    text: formatIncidentTitle(context),
    attachments: [
      {
        color: isOpen ? '#dc2626' : '#16a34a',
        title: formatIncidentTitle(context),
        text: context.reason ?? (isOpen ? 'Service is unreachable' : 'Service recovered'),
        footer: `Pulseflare • ${context.serviceId}`,
        ts: Math.floor(Date.parse(context.checkedAt) / 1000),
      },
    ],
  }

  if (provider.channel) {
    body.channel = provider.channel
  }

  if (provider.username) {
    body.username = provider.username
  }

  const response = await fetcher(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  })

  await assertOkResponse(response, 'Slack webhook returned HTTP')
}

async function deliverTelegramNotification(
  provider: StatusTelegramNotificationProvider,
  context: NotificationPayloadContext,
  fetcher: typeof fetch,
  secrets: Record<string, string>
): Promise<void> {
  const botToken = provider.secretName
    ? resolveNotificationSecret(provider.secretName, secrets)
    : provider.botToken

  if (!botToken) {
    throw new Error(`Missing Telegram bot token for provider ${provider.id}`)
  }

  const response = await fetcher(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: provider.chatId,
      text: formatIncidentSummary(context),
      ...(provider.disableNotification !== undefined
        ? { disable_notification: provider.disableNotification }
        : {}),
    }),
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  })

  await assertOkResponse(response, 'Telegram API returned HTTP')
}

async function deliverNtfyNotification(
  provider: StatusNtfyNotificationProvider,
  context: NotificationPayloadContext,
  fetcher: typeof fetch,
  secrets: Record<string, string>
): Promise<void> {
  const baseUrl = (provider.serverUrl ?? 'https://ntfy.sh').replace(/\/+$/, '')
  const isOpen = context.event === 'incident_opened'
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  })

  if (provider.secretName) {
    const token = resolveNotificationSecret(provider.secretName, secrets)
    headers.set('authorization', `Bearer ${token}`)
  }

  const priority = provider.priority ?? (isOpen ? 'high' : 'default')
  const body = {
    topic: provider.topic,
    title: formatIncidentTitle(context),
    message: context.reason ?? (isOpen ? 'Service is unreachable' : 'Service recovered'),
    priority: NTFY_PRIORITY_MAP[priority],
    tags: provider.tags ?? [isOpen ? 'rotating_light' : 'white_check_mark'],
  }

  const response = await fetcher(baseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  })

  await assertOkResponse(response, 'ntfy returned HTTP')
}

export async function deliverNotification(
  provider: StatusNotificationProvider,
  payload: NotificationPayload,
  fetcher: typeof fetch,
  secrets: Record<string, string>,
  nowMs = Date.now()
): Promise<void> {
  if (provider.type === 'discord') {
    await deliverDiscordNotification(provider, getNotificationPayloadContext(payload), fetcher, secrets)
    return
  }

  if (provider.type === 'slack') {
    await deliverSlackNotification(provider, getNotificationPayloadContext(payload), fetcher, secrets)
    return
  }

  if (provider.type === 'telegram') {
    await deliverTelegramNotification(provider, getNotificationPayloadContext(payload), fetcher, secrets)
    return
  }

  if (provider.type === 'ntfy') {
    await deliverNtfyNotification(provider, getNotificationPayloadContext(payload), fetcher, secrets)
    return
  }

  const method = provider.method ?? 'POST'
  const headers = new Headers(provider.headers)

  if (provider.secretName) {
    const secret = resolveNotificationSecret(provider.secretName, secrets)

    headers.set(
      provider.secretHeader ?? 'authorization',
      `${provider.secretPrefix ?? 'Bearer '}${secret}`
    )
  }

  if (method !== 'GET' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }

  const requestUrl = new URL(provider.url)
  if (method === 'GET') {
    appendWebhookQueryParams(
      requestUrl,
      buildProviderBody(provider, getNotificationPayloadContext(payload))
    )
  }

  const response = await fetcher(requestUrl.toString(), {
    method,
    headers,
    body: getWebhookBody(provider, payload),
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  })

  await assertOkResponse(response, 'Webhook returned HTTP', nowMs)
}

function getRetryDelayMs(attempts: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, 2 ** Math.max(0, attempts - 1) * 60_000)
}

async function markNotificationFailure(
  database: D1Database,
  row: NotificationOutboxRow,
  error: unknown,
  now: Date,
  claimId: string
): Promise<{ status: 'retrying' | 'failed'; attempts: number }> {
  const attempts = row.attempts + 1
  const permanent = error instanceof NotificationDeliveryError && error.permanent
  const status = permanent || attempts >= MAX_NOTIFICATION_ATTEMPTS ? 'failed' : 'retrying'
  const reason = error instanceof Error ? error.message.slice(0, 500) : 'Unknown notification delivery error'
  const retryAfterMs = error instanceof NotificationDeliveryError ? error.retryAfterMs : undefined
  const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(getRetryDelayMs(attempts), retryAfterMs ?? 0))
  const nextAttemptAt = new Date(now.getTime() + delayMs).toISOString()

  await database
    .prepare(
      `
        UPDATE notification_outbox
        SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?,
            claimed_by = NULL, claimed_until = NULL
        WHERE id = ? AND claimed_by = ?
      `
    )
    .bind(status, attempts, nextAttemptAt, reason, row.id, claimId)
    .run()

  return { status, attempts }
}

async function claimNotification(
  database: D1Database,
  rowId: string,
  claimId: string,
  now: Date
): Promise<boolean> {
  const claimedUntil = new Date(now.getTime() + NOTIFICATION_CLAIM_MS).toISOString()
  const result = (await database
    .prepare(
      `
        UPDATE notification_outbox
        SET claimed_by = ?, claimed_until = ?
        WHERE id = ?
          AND status IN ('pending', 'retrying')
          AND next_attempt_at <= ?
          AND (claimed_until IS NULL OR claimed_until <= ?)
      `
    )
    .bind(claimId, claimedUntil, rowId, now.toISOString(), now.toISOString())
    .run()) as { meta?: { changes?: number } } | undefined

  return result?.meta?.changes === undefined || result.meta.changes > 0
}

export async function dispatchPendingNotifications(
  database: D1Database,
  config: StatusConfig,
  fetcher: typeof fetch = globalThis.fetch,
  now = new Date(),
  secrets: Record<string, string> = {},
  logger: ObservabilityLogger = console
): Promise<void> {
  const result = (await database
    .prepare(
      `
        SELECT candidate.id, candidate.provider_id, candidate.event, candidate.incident_id,
               candidate.service_id, candidate.payload_json, candidate.attempts
        FROM notification_outbox AS candidate
        WHERE candidate.status IN ('pending', 'retrying') AND candidate.next_attempt_at <= ?
          AND (candidate.claimed_until IS NULL OR candidate.claimed_until <= ?)
          AND NOT EXISTS (
            SELECT 1
            FROM notification_outbox AS earlier
            WHERE earlier.provider_id = candidate.provider_id
              AND earlier.incident_id IS candidate.incident_id
              AND earlier.service_id = candidate.service_id
              AND earlier.status IN ('pending', 'retrying')
              AND (earlier.created_at < candidate.created_at
                OR (earlier.created_at = candidate.created_at AND earlier.id < candidate.id))
          )
        ORDER BY candidate.created_at ASC, candidate.id ASC
        LIMIT ?
      `
    )
    .bind(now.toISOString(), now.toISOString(), NOTIFICATION_BATCH_SIZE)
    .all()) as { results?: NotificationOutboxRow[] }

  const claimId = crypto.randomUUID()

  const rows = result.results ?? []

  const processRow = async (row: NotificationOutboxRow): Promise<void> => {
    if (!(await claimNotification(database, row.id, claimId, now))) {
      return
    }

    const provider = getProvider(config.notifications.providers, row.provider_id)

    if (!provider) {
      const failure = await markNotificationFailure(
        database,
        row,
        new Error('Notification provider is not configured'),
        now,
        claimId
      )
      emitObservabilityEvent(
        'error',
        'notification.failed',
        {
          providerId: row.provider_id,
          notificationEvent: row.event,
          incidentId: row.incident_id,
          attempts: failure.attempts,
          status: failure.status,
          error: 'Notification provider is not configured',
        },
        logger
      )
      return
    }

    try {
      await deliverNotification(
        provider,
        JSON.parse(row.payload_json) as NotificationPayload,
        fetcher,
        secrets,
        now.getTime()
      )
      await database
        .prepare(
          `
            UPDATE notification_outbox
            SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL,
                claimed_by = NULL, claimed_until = NULL
            WHERE id = ? AND claimed_by = ?
          `
        )
        .bind(now.toISOString(), row.id, claimId)
        .run()
      emitObservabilityEvent(
        'info',
        'notification.delivered',
        {
          providerId: row.provider_id,
          notificationEvent: row.event,
          incidentId: row.incident_id,
          attempts: row.attempts + 1,
        },
        logger
      )
    } catch (error) {
      const failure = await markNotificationFailure(database, row, error, now, claimId)
      emitObservabilityEvent(
        'error',
        'notification.failed',
        {
          providerId: row.provider_id,
          notificationEvent: row.event,
          incidentId: row.incident_id,
          attempts: failure.attempts,
          status: failure.status,
          error: getObservabilityError(error),
        },
        logger
      )
    }
  }

  let nextIndex = 0
  const consume = async (): Promise<void> => {
    while (true) {
      const index = nextIndex
      nextIndex += 1
      const row = rows[index]
      if (!row) return
      await processRow(row)
    }
  }

  await Promise.all(Array.from({ length: Math.min(NOTIFICATION_CONCURRENCY, rows.length) }, () => consume()))
}
