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
    timeoutMs?: number
    expect?: {
      status?: number[]
      bodyIncludes?: string[]
      bodyExcludes?: string[]
    }
    hostname?: string
    recordType?: string
  }
  probe?: {
    kind: 'region' | 'proxy'
    target?: string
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
    if (!expectedToken || providedToken !== expectedToken) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const payload = (await request.json()) as ProbeRequest
    const check = payload.check
    if (!check) {
      return Response.json({ status: 'down', reason: 'Missing check payload' }, { status: 400 })
    }

    if (check.type === 'http' && check.url) {
      const startedAt = Date.now()
      try {
        const response = await fetch(check.url, {
          method: check.method ?? 'GET',
          headers: check.headers,
          body: check.body,
          signal: AbortSignal.timeout(check.timeoutMs ?? 5_000),
        })
        const latencyMs = Date.now() - startedAt
        const ok = check.expect?.status
          ? check.expect.status.includes(response.status)
          : response.status >= 200 && response.status < 300
        await response.body?.cancel().catch(() => undefined)
        return Response.json({
          status: ok ? 'up' : 'down',
          reason: `${check.method ?? 'GET'} ${check.url} -> ${response.status}`,
          latencyMs,
        })
      } catch (error) {
        return Response.json({
          status: 'down',
          reason: error instanceof Error ? error.message : 'HTTP probe failed',
        })
      }
    }

    return Response.json({
      status: 'down',
      reason: `Unsupported check type: ${check.type}`,
    })
  },
}
