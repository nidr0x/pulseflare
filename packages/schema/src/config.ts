export type StatusProbeKind = 'local' | 'region' | 'proxy'

export type StatusProbe = {
  kind: StatusProbeKind
  target?: string
}

export type StatusHttpExpect = {
  status?: number[]
  bodyIncludes?: string[]
  bodyExcludes?: string[]
  headers?: Record<string, string>
  json?: Record<string, string | number | boolean | null>
}

export type StatusDnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'NS'

export type StatusDnsCheck = {
  type: 'dns'
  hostname: string
  recordType?: StatusDnsRecordType
  expectIncludes?: string[]
  timeoutMs?: number
  probe?: StatusProbe
}

export type StatusSecretHeader = {
  secretName: string
  prefix?: string
}

export type StatusHttpCheck = {
  type: 'http'
  url: string
  method?: string
  headers?: Record<string, string>
  secretHeaders?: Record<string, StatusSecretHeader>
  body?: string
  redirect?: 'follow' | 'manual'
  timeoutMs?: number
  expect?: StatusHttpExpect
  probe?: StatusProbe
}

export type StatusTcpCheck = {
  type: 'tcp'
  target: string
  timeoutMs?: number
  probe?: StatusProbe
}

export type StatusHeartbeatCheck = {
  type: 'heartbeat'
  maxAgeMinutes: number
  secretName?: string
  probe?: StatusProbe
}

export type StatusCheck = StatusHttpCheck | StatusTcpCheck | StatusDnsCheck | StatusHeartbeatCheck

export type StatusSiteTheme = 'auto' | 'light' | 'dark'

export type StatusSiteBrand = {
  logo?: string
  icon?: string
  accentColor?: string
  theme?: StatusSiteTheme
}

export type StatusSiteNavigationItem = {
  label: string
  href: string
}

export type StatusSite = {
  name: string
  description?: string
  url?: string
  brand?: StatusSiteBrand
  navigation?: StatusSiteNavigationItem[]
}

export type StatusService = {
  id: string
  name: string
  group?: string
  failurePolicy?: 'all' | 'majority'
  impact?: 'minor' | 'major'
  failureThreshold?: number
  recoveryThreshold?: number
  degradedThresholdMs?: number
  intervalMinutes?: number
  exposeIncidentReason?: boolean
  checks: StatusCheck[]
}

export type StatusNotificationImpact = 'minor' | 'major'

export type StatusNotificationProviderBase = {
  id: string
  minImpact?: StatusNotificationImpact
}

export type StatusWebhookNotificationProvider = StatusNotificationProviderBase & {
  type: 'webhook'
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH'
  headers?: Record<string, string>
  secretName?: string
  secretHeader?: string
  secretPrefix?: string
  bodyTemplate?: Record<string, unknown>
}

export type StatusDiscordNotificationProvider = StatusNotificationProviderBase & {
  type: 'discord'
  webhookUrl?: string
  secretName?: string
  username?: string
  avatarUrl?: string
}

export type StatusSlackNotificationProvider = StatusNotificationProviderBase & {
  type: 'slack'
  webhookUrl?: string
  secretName?: string
  channel?: string
  username?: string
}

export type StatusTelegramNotificationProvider = StatusNotificationProviderBase & {
  type: 'telegram'
  chatId: string
  botToken?: string
  secretName?: string
  disableNotification?: boolean
}

export type StatusNtfyPriority = 'min' | 'low' | 'default' | 'high' | 'urgent'

export type StatusNtfyNotificationProvider = StatusNotificationProviderBase & {
  type: 'ntfy'
  topic: string
  serverUrl?: string
  secretName?: string
  priority?: StatusNtfyPriority
  tags?: string[]
}

export type StatusNotificationProvider =
  | StatusWebhookNotificationProvider
  | StatusDiscordNotificationProvider
  | StatusSlackNotificationProvider
  | StatusTelegramNotificationProvider
  | StatusNtfyNotificationProvider

export type StatusNotifications = {
  gracePeriodMinutes?: number
  providers: StatusNotificationProvider[]
}

export type StatusMaintenance = {
  id: string
  title: string
  body: string
  start: string
  end?: string
  services?: string[]
}

export type StatusConfig = {
  site: StatusSite
  services: StatusService[]
  notifications: StatusNotifications
  maintenances: StatusMaintenance[]
  staleAfterMinutes?: number
  retentionDays?: number
  exposeIncidentReason?: boolean
}

export function defineStatusConfig<const T extends StatusConfig>(config: T): T {
  return config
}

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}`)
  }
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}`)
  }
}

function assertPositiveInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}`)
  }
}

type ParsedUrl = { protocol: string; hostname: string; port: string }
type UrlConstructor = new (input: string) => ParsedUrl

function parseUrl(value: string, label: string): ParsedUrl {
  const UrlCtor = (globalThis as { URL?: UrlConstructor }).URL
  if (!UrlCtor) {
    throw new Error(`Invalid ${label}`)
  }

  try {
    return new UrlCtor(value)
  } catch {
    throw new Error(`Invalid ${label}`)
  }
}

function assertHttpUrl(value: unknown, label: string): asserts value is string {
  assertNonEmptyString(value, label)

  const parsed = parseUrl(value, label)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}`)
  }
}

function assertHttpsUrl(value: unknown, label: string): asserts value is string {
  assertNonEmptyString(value, label)

  const parsed = parseUrl(value, label)
  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}`)
  }
}

function assertTcpTarget(value: unknown, label: string): asserts value is string {
  assertNonEmptyString(value, label)

  const parsed = parseUrl(`tcp://${value}`, label)
  if (!parsed.hostname || !parsed.port) {
    throw new Error(`Invalid ${label}`)
  }

  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}`)
  }
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`)
  }
}

function assertPlainObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  assertRecord(value, label)
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${label}`)
  }

  for (const [index, item] of value.entries()) {
    assertNonEmptyString(item, `${label} ${index}`)
  }
}

function assertHttpStatusArray(value: unknown, label: string): asserts value is number[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${label}`)
  }

  for (const [index, item] of value.entries()) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 100 || item > 599) {
      throw new Error(`Invalid ${label} ${index}`)
    }
  }
}

function assertStringRecord(value: unknown, label: string): asserts value is Record<string, string> {
  assertRecord(value, label)

  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      throw new Error(`Invalid ${label} ${key}`)
    }
  }
}

function assertSecretHeadersRecord(
  value: unknown,
  label: string
): asserts value is Record<string, StatusSecretHeader> {
  assertRecord(value, label)

  for (const [headerName, entry] of Object.entries(value)) {
    assertNonEmptyString(headerName, `${label} header name`)
    assertRecord(entry, `${label} ${headerName}`)
    assertNonEmptyString(entry.secretName, `${label} ${headerName} secretName`)
    if (entry.prefix !== undefined && typeof entry.prefix !== 'string') {
      throw new Error(`Invalid ${label} ${headerName} prefix`)
    }
  }
}

function assertStatusProbe(value: unknown, label: string): asserts value is StatusProbe {
  assertRecord(value, label)

  if (value.kind !== 'local' && value.kind !== 'region' && value.kind !== 'proxy') {
    throw new Error(`Invalid ${label} kind`)
  }

  if (value.kind === 'region') {
    assertNonEmptyString(value.target, `${label} target`)
    return
  }

  if (value.kind === 'proxy') {
    assertHttpsUrl(value.target, `${label} target`)
    return
  }

  if (value.target !== undefined) {
    assertNonEmptyString(value.target, `${label} target`)
  }
}

const MAX_CHECK_TIMEOUT_MS = 30_000

const VALID_DNS_RECORD_TYPES = new Set<StatusDnsRecordType>(['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS'])
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function assertJsonExpectRecord(
  value: unknown,
  label: string
): asserts value is Record<string, string | number | boolean | null> {
  assertRecord(value, label)

  for (const [key, item] of Object.entries(value)) {
    const valid =
      item === null ||
      typeof item === 'string' ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    if (!valid) {
      throw new Error(`Invalid ${label} ${key}`)
    }
  }
}

function assertStatusCheck(value: unknown, serviceId: string, index: number): asserts value is StatusCheck {
  assertRecord(value, `service ${serviceId} check ${index}`)

  if (value.probe !== undefined) {
    assertStatusProbe(value.probe, `service ${serviceId} check ${index} probe`)
  }

  if (value.timeoutMs !== undefined) {
    if (
      typeof value.timeoutMs !== 'number' ||
      !Number.isInteger(value.timeoutMs) ||
      value.timeoutMs < 1 ||
      value.timeoutMs > MAX_CHECK_TIMEOUT_MS
    ) {
      throw new Error(`Invalid service ${serviceId} check ${index} timeoutMs`)
    }
  }

  if (value.type === 'http') {
    assertHttpUrl(value.url, `service ${serviceId} check ${index} url`)

    if (value.method !== undefined) {
      assertNonEmptyString(value.method, `service ${serviceId} check ${index} method`)
    }

    if (value.redirect !== undefined && value.redirect !== 'follow' && value.redirect !== 'manual') {
      throw new Error(`Invalid service ${serviceId} check ${index} redirect`)
    }

    if (value.body !== undefined) {
      if (typeof value.body !== 'string') {
        throw new Error(`Invalid service ${serviceId} check ${index} body`)
      }
    }

    if (value.headers !== undefined) {
      assertStringRecord(value.headers, `service ${serviceId} check ${index} headers`)
    }

    if (value.secretHeaders !== undefined) {
      assertSecretHeadersRecord(
        value.secretHeaders,
        `service ${serviceId} check ${index} secretHeaders`
      )
    }

    if (value.expect !== undefined) {
      assertRecord(value.expect, `service ${serviceId} check ${index} expect`)

      if (value.expect.status !== undefined) {
        assertHttpStatusArray(value.expect.status, `service ${serviceId} check ${index} expect status`)
      }

      if (value.expect.bodyIncludes !== undefined) {
        assertStringArray(value.expect.bodyIncludes, `service ${serviceId} check ${index} expect bodyIncludes`)
      }

      if (value.expect.bodyExcludes !== undefined) {
        assertStringArray(value.expect.bodyExcludes, `service ${serviceId} check ${index} expect bodyExcludes`)
      }

      if (value.expect.headers !== undefined) {
        assertStringRecord(value.expect.headers, `service ${serviceId} check ${index} expect headers`)
      }

      if (value.expect.json !== undefined) {
        assertJsonExpectRecord(value.expect.json, `service ${serviceId} check ${index} expect json`)
      }
    }

    return
  }

  if (value.type === 'tcp') {
    assertTcpTarget(value.target, `service ${serviceId} check ${index} target`)
    return
  }

  if (value.type === 'dns') {
    assertNonEmptyString(value.hostname, `service ${serviceId} check ${index} hostname`)

    if (value.recordType !== undefined) {
      if (typeof value.recordType !== 'string' || !VALID_DNS_RECORD_TYPES.has(value.recordType as StatusDnsRecordType)) {
        throw new Error(`Invalid service ${serviceId} check ${index} recordType`)
      }
    }

    if (value.expectIncludes !== undefined) {
      assertStringArray(value.expectIncludes, `service ${serviceId} check ${index} expectIncludes`)
    }

    return
  }

  if (value.type === 'heartbeat') {
    assertPositiveInteger(value.maxAgeMinutes, `service ${serviceId} check ${index} maxAgeMinutes`)

    if (value.secretName !== undefined) {
      assertNonEmptyString(value.secretName, `service ${serviceId} check ${index} secretName`)
    }

    return
  }

  throw new Error(`Invalid service ${serviceId} check ${index} type`)
}

function assertStatusNavigation(value: unknown, index: number): asserts value is StatusSiteNavigationItem {
  assertRecord(value, `site navigation ${index}`)
  assertNonEmptyString(value.label, `site navigation ${index} label`)
  assertNonEmptyString(value.href, `site navigation ${index} href`)
}

const VALID_NTFY_PRIORITIES = new Set<StatusNtfyPriority>(['min', 'low', 'default', 'high', 'urgent'])

function assertStatusProvider(value: unknown, index: number): asserts value is StatusNotificationProvider {
  assertRecord(value, `notification provider ${index}`)
  assertNonEmptyString(value.id, `notification provider ${index} id`)

  if (value.minImpact !== undefined && value.minImpact !== 'minor' && value.minImpact !== 'major') {
    throw new Error(`Invalid notification provider ${index} minImpact`)
  }

  if (value.secretName !== undefined) {
    assertNonEmptyString(value.secretName, `notification provider ${index} secretName`)
  }

  if (value.type === 'webhook') {
    assertHttpUrl(value.url, `notification provider ${index} url`)

    if (value.method !== undefined) {
      if (value.method !== 'GET' && value.method !== 'POST' && value.method !== 'PUT' && value.method !== 'PATCH') {
        throw new Error(`Invalid notification provider ${index} method`)
      }
    }

    if (value.headers !== undefined) {
      assertStringRecord(value.headers, `notification provider ${index} headers`)
    }

    if (value.secretHeader !== undefined) {
      assertNonEmptyString(value.secretHeader, `notification provider ${index} secretHeader`)
    }

    if (value.secretPrefix !== undefined && typeof value.secretPrefix !== 'string') {
      throw new Error(`Invalid notification provider ${index} secretPrefix`)
    }

    if (value.bodyTemplate !== undefined) {
      assertPlainObject(value.bodyTemplate, `notification provider ${index} bodyTemplate`)
    }

    return
  }

  if (value.type === 'discord') {
    if (value.webhookUrl === undefined && value.secretName === undefined) {
      throw new Error(`Invalid notification provider ${index}: discord requires webhookUrl or secretName`)
    }

    if (value.webhookUrl !== undefined) {
      assertHttpsUrl(value.webhookUrl, `notification provider ${index} webhookUrl`)
    }

    if (value.username !== undefined) {
      assertNonEmptyString(value.username, `notification provider ${index} username`)
    }

    if (value.avatarUrl !== undefined) {
      assertHttpUrl(value.avatarUrl, `notification provider ${index} avatarUrl`)
    }

    return
  }

  if (value.type === 'slack') {
    if (value.webhookUrl === undefined && value.secretName === undefined) {
      throw new Error(`Invalid notification provider ${index}: slack requires webhookUrl or secretName`)
    }

    if (value.webhookUrl !== undefined) {
      assertHttpsUrl(value.webhookUrl, `notification provider ${index} webhookUrl`)
    }

    if (value.channel !== undefined) {
      assertNonEmptyString(value.channel, `notification provider ${index} channel`)
    }

    if (value.username !== undefined) {
      assertNonEmptyString(value.username, `notification provider ${index} username`)
    }

    return
  }

  if (value.type === 'telegram') {
    assertNonEmptyString(value.chatId, `notification provider ${index} chatId`)

    if (value.botToken === undefined && value.secretName === undefined) {
      throw new Error(`Invalid notification provider ${index}: telegram requires botToken or secretName`)
    }

    if (value.botToken !== undefined) {
      assertNonEmptyString(value.botToken, `notification provider ${index} botToken`)
    }

    if (value.disableNotification !== undefined && typeof value.disableNotification !== 'boolean') {
      throw new Error(`Invalid notification provider ${index} disableNotification`)
    }

    return
  }

  if (value.type === 'ntfy') {
    assertNonEmptyString(value.topic, `notification provider ${index} topic`)

    if (value.serverUrl !== undefined) {
      assertHttpUrl(value.serverUrl, `notification provider ${index} serverUrl`)
    }

    if (value.priority !== undefined) {
      if (typeof value.priority !== 'string' || !VALID_NTFY_PRIORITIES.has(value.priority as StatusNtfyPriority)) {
        throw new Error(`Invalid notification provider ${index} priority`)
      }
    }

    if (value.tags !== undefined) {
      if (!Array.isArray(value.tags)) {
        throw new Error(`Invalid notification provider ${index} tags`)
      }

      for (const [tagIndex, tag] of value.tags.entries()) {
        assertNonEmptyString(tag, `notification provider ${index} tag ${tagIndex}`)
      }
    }

    return
  }

  throw new Error(`Invalid notification provider ${index} type`)
}

function assertStatusMaintenance(value: unknown, index: number, serviceIds: Set<string>): asserts value is StatusMaintenance {
  assertRecord(value, `maintenance ${index}`)
  assertNonEmptyString(value.id, `maintenance ${index} id`)
  assertNonEmptyString(value.title, `maintenance ${index} title`)
  assertNonEmptyString(value.body, `maintenance ${index} body`)
  assertNonEmptyString(value.start, `maintenance ${index} start`)

  // Scheduling compares parsed timestamps, so reject unparseable values and
  // inverted windows up front instead of producing silent NaN scheduling.
  const startMs = Date.parse(value.start)

  if (!Number.isFinite(startMs)) {
    throw new Error(`Invalid maintenance ${index} start date`)
  }

  if (value.end !== undefined) {
    assertNonEmptyString(value.end, `maintenance ${index} end`)

    const endMs = Date.parse(value.end)

    if (!Number.isFinite(endMs)) {
      throw new Error(`Invalid maintenance ${index} end date`)
    }

    if (endMs <= startMs) {
      throw new Error(`Invalid maintenance ${index} end before start`)
    }
  }

  const services = value.services
  if (services !== undefined) {
    if (!Array.isArray(services)) {
      throw new Error(`Invalid maintenance ${index} services`)
    }

    for (const [serviceIndex, serviceId] of services.entries()) {
      assertNonEmptyString(serviceId, `maintenance ${index} service ${serviceIndex}`)

      if (!serviceIds.has(serviceId)) {
        throw new Error(`Invalid maintenance ${index} service reference: ${serviceId}`)
      }
    }
  }
}

export function parseStatusConfig(config: unknown): StatusConfig {
  assertRecord(config, 'config')
  const site = config.site
  assertRecord(site, 'site')
  assertNonEmptyString(site.name, 'site name')

  if (site.description !== undefined) {
    assertNonEmptyString(site.description, 'site description')
  }

  if (site.url !== undefined) {
    assertHttpUrl(site.url, 'site url')
  }

  const brand = site.brand
  if (brand !== undefined) {
    assertRecord(brand, 'site brand')

    if (brand.logo !== undefined) {
      assertNonEmptyString(brand.logo, 'site brand logo')
    }

    if (brand.icon !== undefined) {
      assertNonEmptyString(brand.icon, 'site brand icon')
    }

    if (brand.accentColor !== undefined) {
      if (typeof brand.accentColor !== 'string' || !HEX_COLOR_PATTERN.test(brand.accentColor)) {
        throw new Error('Invalid site brand accentColor')
      }
    }

    if (brand.theme !== undefined && brand.theme !== 'auto' && brand.theme !== 'light' && brand.theme !== 'dark') {
      throw new Error('Invalid site brand theme')
    }
  }

  if (site.navigation !== undefined) {
    if (!Array.isArray(site.navigation)) {
      throw new Error('Invalid site navigation')
    }

    site.navigation.forEach((navigationItem, index) => {
      assertStatusNavigation(navigationItem, index)
    })
  }

  const services = config.services
  if (!Array.isArray(services)) {
    throw new Error('Invalid services')
  }

  const serviceIds = new Set<string>()

  for (const [index, service] of services.entries()) {
    assertRecord(service, `service ${index}`)
    assertNonEmptyString(service.id, `service ${index} id`)
    assertNonEmptyString(service.name, `service ${index} name`)

    if (serviceIds.has(service.id)) {
      throw new Error(`Duplicate service id: ${service.id}`)
    }

    serviceIds.add(service.id)

    if (service.group !== undefined) {
      assertNonEmptyString(service.group, `service ${service.id} group`)
    }

    if (service.failurePolicy !== undefined && service.failurePolicy !== 'all' && service.failurePolicy !== 'majority') {
      throw new Error(`Invalid service ${service.id} failure policy`)
    }

    if (service.impact !== undefined && service.impact !== 'minor' && service.impact !== 'major') {
      throw new Error(`Invalid service ${service.id} impact`)
    }

    if (service.failureThreshold !== undefined) {
      assertPositiveInteger(service.failureThreshold, `service ${service.id} failure threshold`)
    }

    if (service.recoveryThreshold !== undefined) {
      assertPositiveInteger(service.recoveryThreshold, `service ${service.id} recovery threshold`)
    }

    if (service.degradedThresholdMs !== undefined) {
      assertPositiveInteger(service.degradedThresholdMs, `service ${service.id} degraded threshold`)
    }

    if (service.intervalMinutes !== undefined) {
      assertPositiveInteger(service.intervalMinutes, `service ${service.id} interval minutes`)
    }

    if (service.exposeIncidentReason !== undefined && typeof service.exposeIncidentReason !== 'boolean') {
      throw new Error(`Invalid service ${service.id} exposeIncidentReason`)
    }

    if (!Array.isArray(service.checks) || service.checks.length === 0) {
      throw new Error(`Invalid service ${service.id} checks`)
    }

    for (const [checkIndex, check] of service.checks.entries()) {
      assertStatusCheck(check, service.id, checkIndex)
    }
  }

  const notifications = config.notifications as {
    gracePeriodMinutes?: unknown
    providers?: unknown
  }
  if (!notifications || typeof notifications !== 'object' || Array.isArray(notifications)) {
    throw new Error('Invalid notifications')
  }

  const gracePeriodMinutes = notifications.gracePeriodMinutes
  if (gracePeriodMinutes !== undefined) {
    assertNonNegativeInteger(gracePeriodMinutes, 'notifications grace period')
  }

  if (!Array.isArray(notifications.providers)) {
    throw new Error('Invalid notification providers')
  }

  const providerIds = new Set<string>()
  for (const [index, provider] of notifications.providers.entries()) {
    assertStatusProvider(provider, index)

    if (providerIds.has(provider.id)) {
      throw new Error(`Duplicate notification provider id: ${provider.id}`)
    }

    providerIds.add(provider.id)
  }

  const maintenances = config.maintenances
  if (!Array.isArray(maintenances)) {
    throw new Error('Invalid maintenances')
  }

  const knownServiceIds = serviceIds

  const maintenanceIds = new Set<string>()

  for (const [index, maintenance] of maintenances.entries()) {
    assertStatusMaintenance(maintenance, index, knownServiceIds)

    if (maintenanceIds.has(maintenance.id)) {
      throw new Error(`Duplicate maintenance id: ${maintenance.id}`)
    }

    maintenanceIds.add(maintenance.id)
  }

  if (config.staleAfterMinutes !== undefined) {
    assertPositiveInteger(config.staleAfterMinutes, 'stale after minutes')
  }

  if (config.retentionDays !== undefined) {
    assertPositiveInteger(config.retentionDays, 'retention days')
  }

  if (config.exposeIncidentReason !== undefined && typeof config.exposeIncidentReason !== 'boolean') {
    throw new Error('Invalid exposeIncidentReason')
  }

  return config as StatusConfig
}
