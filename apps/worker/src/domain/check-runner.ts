import type { StatusCheck, StatusDnsCheck, StatusHttpCheck } from '@pulseflare/schema'

export type CheckRunResult = {
  status: 'up' | 'down'
  reason: string
  latencyMs?: number
  locationLabel?: string
}

type Fetcher = typeof fetch
type TcpConnector = (address: { hostname: string; port: number }) => {
  opened: Promise<unknown>
  close(): Promise<void>
}

const MAX_RESPONSE_BODY_BYTES = 64 * 1024
const DEFAULT_HTTP_CHECK_TIMEOUT_MS = 5_000
const DEFAULT_TCP_CHECK_TIMEOUT_MS = 3_000
const DEFAULT_DNS_CHECK_TIMEOUT_MS = 5_000
const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 15_000
const MAX_REMOTE_LATENCY_MS = 10 * 60_000
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query'

function resolveDotPath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

async function runDnsCheck(check: StatusDnsCheck, fetcher: Fetcher): Promise<CheckRunResult> {
  const recordType = check.recordType ?? 'A'
  const queryUrl = `${DOH_ENDPOINT}?name=${encodeURIComponent(check.hostname)}&type=${encodeURIComponent(recordType)}`
  const startedAt = Date.now()

  try {
    const response = await fetcher(queryUrl, {
      method: 'GET',
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(check.timeoutMs ?? DEFAULT_DNS_CHECK_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return {
        status: 'down',
        reason: `DNS query for ${check.hostname} (${recordType}) returned HTTP ${response.status}`,
        latencyMs,
      }
    }

    const payload = (await response.json()) as {
      Status?: number
      Answer?: Array<{ data?: string }>
    }

    if (payload.Status !== 0) {
      return {
        status: 'down',
        reason: `DNS query for ${check.hostname} (${recordType}) failed with status ${payload.Status ?? 'unknown'}`,
        latencyMs,
      }
    }

    const answers = (payload.Answer ?? [])
      .map((entry) => entry.data)
      .filter((data): data is string => typeof data === 'string' && data.length > 0)

    if (answers.length === 0) {
      return {
        status: 'down',
        reason: `DNS query for ${check.hostname} (${recordType}) returned no answers`,
        latencyMs,
      }
    }

    for (const expected of check.expectIncludes ?? []) {
      const matched = answers.some((answer) => answer.toLowerCase().includes(expected.toLowerCase()))
      if (!matched) {
        return {
          status: 'down',
          reason: `Expected DNS ${recordType} answer for ${check.hostname} to include "${expected}"`,
          latencyMs,
        }
      }
    }

    return {
      status: 'up',
      reason: `DNS ${check.hostname} (${recordType}) -> ${answers.join(', ')}`,
      latencyMs,
    }
  } catch (error) {
    return {
      status: 'down',
      reason: error instanceof Error ? error.message : `DNS query failed for ${check.hostname}`,
    }
  }
}

function formatExpectedStatuses(statuses: number[]): string {
  return statuses.join(', ')
}

async function readResponseBody(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'))

  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BODY_BYTES) {
    throw new Error(`Response body exceeded ${MAX_RESPONSE_BODY_BYTES} byte limit`)
  }

  if (!response.body) {
    return ''
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytesRead = 0
  let bodyText = ''

  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) {
        bodyText += decoder.decode()
        return bodyText
      }

      bytesRead += value.byteLength

      if (bytesRead > MAX_RESPONSE_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`Response body exceeded ${MAX_RESPONSE_BODY_BYTES} byte limit`)
      }

      bodyText += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

function parseTcpTarget(target: string): { hostname: string; port: number } {
  let parsed: URL

  try {
    parsed = new URL(`tcp://${target}`)
  } catch {
    throw new Error(`Invalid TCP target: ${target}`)
  }

  if (!parsed.hostname || !parsed.port) {
    throw new Error(`TCP target must include host and port: ${target}`)
  }

  return {
    hostname: parsed.hostname,
    port: Number(parsed.port),
  }
}

async function runTcpCheck(
  target: string,
  timeoutMs: number | undefined,
  tcpConnect: TcpConnector
): Promise<CheckRunResult> {
  const address = parseTcpTarget(target)
  const startedAt = Date.now()
  const socket = tcpConnect(address)
  const effectiveTimeoutMs = timeoutMs ?? DEFAULT_TCP_CHECK_TIMEOUT_MS
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  try {
    await Promise.race([
      socket.opened,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`TCP connect timed out after ${effectiveTimeoutMs} ms`)),
          effectiveTimeoutMs
        )
      }),
    ])

    await socket.close()

    return {
      status: 'up',
      reason: `TCP ${target} connected`,
      latencyMs: Date.now() - startedAt,
    }
  } catch (error) {
    void socket.close().catch(() => undefined)

    return {
      status: 'down',
      reason: error instanceof Error ? error.message : `TCP connection failed for ${target}`,
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  }
}

async function getDefaultTcpConnector(): Promise<TcpConnector> {
  const runtime = await import('cloudflare:sockets')
  return runtime.connect
}

function isRemoteProbeUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function isSecureRemoteProbeUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function getProbeLocationLabel(check: StatusCheck): string | undefined {
  if (check.probe?.kind === 'proxy') {
    return 'proxy'
  }

  if (check.probe?.kind !== 'region') {
    return undefined
  }

  const target = (check.probe.target ?? 'unknown').trim().replace(/[^a-zA-Z0-9._:-]/g, '-').slice(0, 64)
  return `region:${target || 'unknown'}`
}

function withLocationLabel(result: CheckRunResult, locationLabel: string | undefined): CheckRunResult {
  return locationLabel ? { ...result, locationLabel } : result
}

function parseRemoteProbePayload(body: string): CheckRunResult | null {
  let value: unknown

  try {
    value = JSON.parse(body)
  } catch {
    return null
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const payload = value as Record<string, unknown>
  if (
    (payload.status !== 'up' && payload.status !== 'down') ||
    typeof payload.reason !== 'string' ||
    payload.reason.trim().length === 0
  ) {
    return null
  }

  if (
    payload.latencyMs !== undefined &&
    (typeof payload.latencyMs !== 'number' ||
      !Number.isFinite(payload.latencyMs) ||
      !Number.isInteger(payload.latencyMs) ||
      payload.latencyMs < 0 ||
      payload.latencyMs > MAX_REMOTE_LATENCY_MS)
  ) {
    return null
  }

  return {
    status: payload.status,
    reason: payload.reason,
    ...(payload.latencyMs === undefined ? {} : { latencyMs: payload.latencyMs }),
  }
}

async function runRemoteProbe(
  check: StatusCheck,
  endpoint: string,
  fetcher: Fetcher,
  authorizationToken?: string
): Promise<CheckRunResult> {
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }

    if (authorizationToken) {
      headers.authorization = `Bearer ${authorizationToken}`
    }

    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        check,
        probe: check.probe,
      }),
      signal: AbortSignal.timeout(
        ('timeoutMs' in check ? check.timeoutMs : undefined) ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS
      ),
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return {
        status: 'down',
        reason: `Remote probe request failed with ${response.status}`,
      }
    }

    const payload = parseRemoteProbePayload(await readResponseBody(response))
    if (!payload) {
      return {
        status: 'down',
        reason: 'Remote probe returned an invalid status payload',
      }
    }

    return payload
  } catch (error) {
    return {
      status: 'down',
      reason: error instanceof Error ? error.message : `Remote probe failed for ${endpoint}`,
    }
  }
}

function resolveHttpCheckHeaders(
  check: StatusHttpCheck,
  secrets: Record<string, string>
): { ok: true; headers?: Record<string, string> } | { ok: false; reason: string } {
  const merged: Record<string, string> = { ...(check.headers ?? {}) }

  for (const [headerName, spec] of Object.entries(check.secretHeaders ?? {})) {
    const secretValue = secrets[spec.secretName]
    if (!secretValue) {
      return { ok: false, reason: `Missing check secret: ${spec.secretName}` }
    }
    merged[headerName] = `${spec.prefix ?? ''}${secretValue}`
  }

  return { ok: true, headers: Object.keys(merged).length > 0 ? merged : undefined }
}

export async function runConfiguredCheck(
  check: StatusCheck,
  fetcher: Fetcher = globalThis.fetch,
  tcpConnect?: TcpConnector,
  remoteProbeUrl?: string,
  remoteProbeToken?: string,
  secrets: Record<string, string> = {},
  heartbeatContext?: { lastHeartbeatAt?: string | null; checkedAt?: string }
): Promise<CheckRunResult> {
  const locationLabel = getProbeLocationLabel(check)
  let effectiveCheck: StatusCheck = check

  if (check.type === 'http' && check.secretHeaders) {
    const resolved = resolveHttpCheckHeaders(check, secrets)
    if (!resolved.ok) {
      return withLocationLabel({ status: 'down', reason: resolved.reason }, locationLabel)
    }
    const { secretHeaders: _secretHeaders, ...rest } = check
    effectiveCheck = { ...rest, ...(resolved.headers ? { headers: resolved.headers } : {}) }
  }

  if (effectiveCheck.probe?.kind === 'proxy') {
    if (
      !effectiveCheck.probe.target ||
      !isRemoteProbeUrl(effectiveCheck.probe.target) ||
      !isSecureRemoteProbeUrl(effectiveCheck.probe.target)
    ) {
      return withLocationLabel(
        {
          status: 'down',
          reason: 'Proxy probe target must be a valid HTTPS URL',
        },
        locationLabel
      )
    }

    return withLocationLabel(
      await runRemoteProbe(effectiveCheck, effectiveCheck.probe.target, fetcher, remoteProbeToken),
      locationLabel
    )
  }

  if (effectiveCheck.probe?.kind === 'region') {
    if (!remoteProbeUrl) {
      return withLocationLabel(
        {
          status: 'down',
          reason: `No shared remote probe endpoint configured for region probe ${effectiveCheck.probe.target ?? 'unknown'}`,
        },
        locationLabel
      )
    }

    if (!isSecureRemoteProbeUrl(remoteProbeUrl)) {
      return withLocationLabel(
        {
          status: 'down',
          reason: 'Shared remote probe endpoint must use HTTPS',
        },
        locationLabel
      )
    }

    if (!remoteProbeToken) {
      return withLocationLabel(
        {
          status: 'down',
          reason: `No shared remote probe token configured for region probe ${effectiveCheck.probe.target ?? 'unknown'}`,
        },
        locationLabel
      )
    }

    return withLocationLabel(
      await runRemoteProbe(effectiveCheck, remoteProbeUrl, fetcher, remoteProbeToken),
      locationLabel
    )
  }

  if (effectiveCheck.type === 'tcp') {
    return runTcpCheck(
      effectiveCheck.target,
      effectiveCheck.timeoutMs,
      tcpConnect ?? (await getDefaultTcpConnector())
    )
  }

  if (effectiveCheck.type === 'dns') {
    return runDnsCheck(effectiveCheck, fetcher)
  }

  if (effectiveCheck.type === 'heartbeat') {
    const lastHeartbeatAt = heartbeatContext?.lastHeartbeatAt
    if (!lastHeartbeatAt) {
      return {
        status: 'down',
        reason: 'No heartbeat received yet',
        locationLabel: 'heartbeat',
      }
    }

    const nowMs = Date.parse(heartbeatContext?.checkedAt ?? new Date().toISOString())
    const lastMs = Date.parse(lastHeartbeatAt)
    const ageMs = nowMs - lastMs

    if (!Number.isFinite(lastMs) || ageMs > effectiveCheck.maxAgeMinutes * 60_000) {
      return {
        status: 'down',
        reason: `Heartbeat overdue (last received ${lastHeartbeatAt})`,
        locationLabel: 'heartbeat',
      }
    }

    return {
      status: 'up',
      reason: `Heartbeat received ${Math.max(0, Math.round(ageMs / 60_000))}m ago`,
      locationLabel: 'heartbeat',
    }
  }

  const method = effectiveCheck.method ?? 'GET'
  const startedAt = Date.now()

  try {
    const response = await fetcher(effectiveCheck.url, {
      method,
      headers: effectiveCheck.headers,
      body: effectiveCheck.body,
      ...(effectiveCheck.redirect ? { redirect: effectiveCheck.redirect } : {}),
      signal: AbortSignal.timeout(effectiveCheck.timeoutMs ?? DEFAULT_HTTP_CHECK_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt

    if (effectiveCheck.expect?.status && !effectiveCheck.expect.status.includes(response.status)) {
      await response.body?.cancel().catch(() => undefined)
      return {
        status: 'down',
        reason: `Expected HTTP status ${formatExpectedStatuses(effectiveCheck.expect.status)} but received ${response.status}`,
        latencyMs,
      }
    }

    if (!effectiveCheck.expect?.status && (response.status < 200 || response.status >= 300)) {
      await response.body?.cancel().catch(() => undefined)
      return {
        status: 'down',
        reason: `Expected a 2xx HTTP status but received ${response.status}`,
        latencyMs,
      }
    }

    const expectedHeaders = Object.entries(effectiveCheck.expect?.headers ?? {})
    for (const [headerName, expectedValue] of expectedHeaders) {
      const actualValue = response.headers.get(headerName)
      if (actualValue?.trim() !== expectedValue.trim()) {
        await response.body?.cancel().catch(() => undefined)
        return {
          status: 'down',
          reason: `Expected response header "${headerName}" to equal "${expectedValue}" but received "${actualValue ?? ''}"`,
          latencyMs,
        }
      }
    }

    const expectedJsonEntries = Object.entries(effectiveCheck.expect?.json ?? {})
    const bodyExpectations = [
      ...(effectiveCheck.expect?.bodyIncludes ?? []),
      ...(effectiveCheck.expect?.bodyExcludes ?? []),
    ]
    let bodyText = ''
    if (bodyExpectations.length > 0 || expectedJsonEntries.length > 0) {
      bodyText = await readResponseBody(response)
    } else {
      await response.body?.cancel().catch(() => undefined)
    }

    for (const expectedText of effectiveCheck.expect?.bodyIncludes ?? []) {
      if (!bodyText.includes(expectedText)) {
        return {
          status: 'down',
          reason: `Expected response body to include "${expectedText}"`,
          latencyMs,
        }
      }
    }

    for (const excludedText of effectiveCheck.expect?.bodyExcludes ?? []) {
      if (bodyText.includes(excludedText)) {
        return {
          status: 'down',
          reason: `Expected response body to exclude "${excludedText}"`,
          latencyMs,
        }
      }
    }

    if (expectedJsonEntries.length > 0) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(bodyText)
      } catch {
        return {
          status: 'down',
          reason: 'Expected response body to be valid JSON',
          latencyMs,
        }
      }

      for (const [path, expectedValue] of expectedJsonEntries) {
        const actualValue = resolveDotPath(parsedJson, path)
        if (actualValue !== expectedValue) {
          return {
            status: 'down',
            reason: `Expected JSON field "${path}" to equal ${JSON.stringify(expectedValue)} but received ${JSON.stringify(actualValue)}`,
            latencyMs,
          }
        }
      }
    }

    return {
      status: 'up',
      reason: `${method} ${effectiveCheck.url} -> ${response.status}`,
      latencyMs,
    }
  } catch (error) {
    return {
      status: 'down',
      reason: error instanceof Error ? error.message : `Request failed for ${effectiveCheck.url}`,
    }
  }
}
