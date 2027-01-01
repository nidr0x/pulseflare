type Env = {
  REMOTE_PROBE_TOKEN?: string
}

type ProbeRequest = {
  check?: {
    type: 'http' | 'tcp' | 'dns'
    url?: string
    method?: string
    headers?: Record<string, string>
    body?: string
    redirect?: 'follow' | 'manual'
    timeoutMs?: number
    expect?: {
      status?: number[]
      bodyIncludes?: string[]
      bodyExcludes?: string[]
      headers?: Record<string, string>
      json?: Record<string, string | number | boolean | null>
    }
    target?: string
    hostname?: string
    recordType?: string
    expectIncludes?: string[]
  }
  probe?: {
    kind: 'region' | 'proxy'
    target?: string
  }
}

const MAX_RESPONSE_BODY_BYTES = 64 * 1024
const DEFAULT_HTTP_TIMEOUT_MS = 5_000
const DEFAULT_TCP_TIMEOUT_MS = 3_000
const DEFAULT_DNS_TIMEOUT_MS = 5_000
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query'
const textEncoder = new TextEncoder()

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(left)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(right)),
  ])

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean
  }

  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(leftHash, rightHash)
  }

  const leftBytes = new Uint8Array(leftHash)
  const rightBytes = new Uint8Array(rightHash)
  let diff = 0

  for (let index = 0; index < leftBytes.length; index += 1) {
    diff |= leftBytes[index]! ^ rightBytes[index]!
  }

  return diff === 0
}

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

async function runHttpProbe(check: NonNullable<ProbeRequest['check']>): Promise<Response> {
  const method = check.method ?? 'GET'
  const startedAt = Date.now()
  try {
    const response = await fetch(check.url!, {
      method,
      headers: check.headers,
      body: check.body,
      ...(check.redirect ? { redirect: check.redirect } : {}),
      signal: AbortSignal.timeout(check.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt
    const expectedStatuses = check.expect?.status
    const statusOk = expectedStatuses
      ? expectedStatuses.includes(response.status)
      : response.status >= 200 && response.status < 300

    if (!statusOk) {
      await response.body?.cancel().catch(() => undefined)
      return Response.json({
        status: 'down',
        reason: expectedStatuses
          ? `Expected HTTP status ${expectedStatuses.join(', ')} but received ${response.status}`
          : `Expected a 2xx HTTP status but received ${response.status}`,
        latencyMs,
      })
    }

    for (const [headerName, expectedValue] of Object.entries(check.expect?.headers ?? {})) {
      const actualValue = response.headers.get(headerName)
      if (actualValue?.trim() !== expectedValue.trim()) {
        await response.body?.cancel().catch(() => undefined)
        return Response.json({
          status: 'down',
          reason: `Expected response header "${headerName}" to equal "${expectedValue}" but received "${actualValue ?? ''}"`,
          latencyMs,
        })
      }
    }

    const expectedJsonEntries = Object.entries(check.expect?.json ?? {})
    const bodyExpectations = [
      ...(check.expect?.bodyIncludes ?? []),
      ...(check.expect?.bodyExcludes ?? []),
    ]
    let bodyText = ''
    if (bodyExpectations.length > 0 || expectedJsonEntries.length > 0) {
      bodyText = await readResponseBody(response)
    } else {
      await response.body?.cancel().catch(() => undefined)
    }

    for (const expectedText of check.expect?.bodyIncludes ?? []) {
      if (!bodyText.includes(expectedText)) {
        return Response.json({
          status: 'down',
          reason: `Expected response body to include "${expectedText}"`,
          latencyMs,
        })
      }
    }

    for (const excludedText of check.expect?.bodyExcludes ?? []) {
      if (bodyText.includes(excludedText)) {
        return Response.json({
          status: 'down',
          reason: `Expected response body to exclude "${excludedText}"`,
          latencyMs,
        })
      }
    }

    if (expectedJsonEntries.length > 0) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(bodyText)
      } catch {
        return Response.json({
          status: 'down',
          reason: 'Expected response body to be valid JSON',
          latencyMs,
        })
      }

      for (const [path, expectedValue] of expectedJsonEntries) {
        const actualValue = resolveDotPath(parsedJson, path)
        if (actualValue !== expectedValue) {
          return Response.json({
            status: 'down',
            reason: `Expected JSON field "${path}" to equal ${JSON.stringify(expectedValue)} but received ${JSON.stringify(actualValue)}`,
            latencyMs,
          })
        }
      }
    }

    return Response.json({
      status: 'up',
      reason: `${method} ${check.url} -> ${response.status}`,
      latencyMs,
    })
  } catch (error) {
    return Response.json({
      status: 'down',
      reason: error instanceof Error ? error.message : 'HTTP probe failed',
    })
  }
}

async function runDnsProbe(check: NonNullable<ProbeRequest['check']>): Promise<Response> {
  const hostname = check.hostname!
  const recordType = check.recordType ?? 'A'
  const queryUrl = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${encodeURIComponent(recordType)}`
  const startedAt = Date.now()

  try {
    const response = await fetch(queryUrl, {
      method: 'GET',
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(check.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return Response.json({
        status: 'down',
        reason: `DNS query for ${hostname} (${recordType}) returned HTTP ${response.status}`,
        latencyMs,
      })
    }

    const payload = (await response.json()) as {
      Status?: number
      Answer?: Array<{ data?: string }>
    }

    if (payload.Status !== 0) {
      return Response.json({
        status: 'down',
        reason: `DNS query for ${hostname} (${recordType}) failed with status ${payload.Status ?? 'unknown'}`,
        latencyMs,
      })
    }

    const answers = (payload.Answer ?? [])
      .map((entry) => entry.data)
      .filter((data): data is string => typeof data === 'string' && data.length > 0)

    if (answers.length === 0) {
      return Response.json({
        status: 'down',
        reason: `DNS query for ${hostname} (${recordType}) returned no answers`,
        latencyMs,
      })
    }

    for (const expected of check.expectIncludes ?? []) {
      const matched = answers.some((answer) => answer.toLowerCase().includes(expected.toLowerCase()))
      if (!matched) {
        return Response.json({
          status: 'down',
          reason: `Expected DNS ${recordType} answer for ${hostname} to include "${expected}"`,
          latencyMs,
        })
      }
    }

    return Response.json({
      status: 'up',
      reason: `DNS ${hostname} (${recordType}) -> ${answers.join(', ')}`,
      latencyMs,
    })
  } catch (error) {
    return Response.json({
      status: 'down',
      reason: error instanceof Error ? error.message : `DNS probe failed for ${hostname}`,
    })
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
  return { hostname: parsed.hostname, port: Number(parsed.port) }
}

async function runTcpProbe(check: NonNullable<ProbeRequest['check']>): Promise<Response> {
  const target = check.target!
  const effectiveTimeoutMs = check.timeoutMs ?? DEFAULT_TCP_TIMEOUT_MS
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let socket: { opened: Promise<unknown>; close(): Promise<void> } | undefined

  try {
    const address = parseTcpTarget(target)
    const runtime = await import('cloudflare:sockets')
    const startedAt = Date.now()
    socket = runtime.connect(address)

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
    return Response.json({
      status: 'up',
      reason: `TCP ${target} connected`,
      latencyMs: Date.now() - startedAt,
    })
  } catch (error) {
    if (socket) {
      void socket.close().catch(() => undefined)
    }
    return Response.json({
      status: 'down',
      reason: error instanceof Error ? error.message : `TCP connection failed for ${target}`,
    })
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ error: 'Method Not Allowed' }, { status: 405 })
    }

    const expectedToken = env.REMOTE_PROBE_TOKEN
    const auth = request.headers.get('authorization')
    const providedToken = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined
    if (!expectedToken || !providedToken || !(await constantTimeEqual(providedToken, expectedToken))) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const payload = (await request.json()) as ProbeRequest
    const check = payload.check
    if (!check) {
      return Response.json({ status: 'down', reason: 'Missing check payload' }, { status: 400 })
    }

    if (check.type === 'http' && check.url) {
      return runHttpProbe(check)
    }

    if (check.type === 'dns' && check.hostname) {
      return runDnsProbe(check)
    }

    if (check.type === 'tcp' && check.target) {
      return runTcpProbe(check)
    }

    return Response.json({
      status: 'down',
      reason: `Unsupported check type: ${check.type}`,
    })
  },
}
