import { handleBootstrapInstall, handleTestNotification } from './routes/bootstrap'
import { handleHeartbeatPing } from './routes/heartbeat'
import { handleMcpRequest } from './routes/mcp'
import { getWorkerAssets } from './config'
import { getRuntimeConfig } from './install'
import { getObservabilityError, emitObservabilityEvent } from './observability'
import { withSecurityHeaders } from './security'
import { runScheduledChecks } from './domain/scheduler'
import {
  getDefaultCache,
  purgePublicRouteCache,
  readFromEdgeCache,
  storeInEdgeCache,
} from './edge-cache'
import {
  handlePublicBadge,
  handlePublicFeed,
  handlePublicGlobalBadge,
  handlePublicIncidents,
  handlePublicMaintenance,
  handlePublicServices,
  handlePublicSnapshot,
  handlePublicSummary,
  handleHealth,
} from './routes/public'

type PublicRoute = {
  handler: (env: unknown) => Promise<Response>
  cache: boolean
}

const PUBLIC_ROUTES = new Map<string, PublicRoute>([
  ['/api/public/summary', { handler: handlePublicSummary, cache: true }],
  ['/api/public/snapshot', { handler: handlePublicSnapshot, cache: true }],
  ['/api/public/services', { handler: handlePublicServices, cache: true }],
  ['/api/public/incidents', { handler: handlePublicIncidents, cache: true }],
  ['/api/public/maintenance', { handler: handlePublicMaintenance, cache: true }],
  ['/api/public/feed.xml', { handler: handlePublicFeed, cache: true }],
  ['/api/public/badge.svg', { handler: handlePublicGlobalBadge, cache: true }],
  ['/api/health', { handler: handleHealth, cache: false }],
])

function resolvePublicRoute(pathname: string): PublicRoute | undefined {
  const staticRoute = PUBLIC_ROUTES.get(pathname)
  if (staticRoute) {
    return staticRoute
  }

  const badgeMatch = pathname.match(/^\/api\/public\/badge\/([^/]+)\.svg$/)
  if (badgeMatch?.[1]) {
    const serviceId = decodeURIComponent(badgeMatch[1])
    return {
      handler: (env) => handlePublicBadge(env, serviceId),
      cache: true,
    }
  }

  return undefined
}

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { error: 'Method Not Allowed' },
    {
      status: 405,
      headers: { allow },
    }
  )
}

function withCorsHeaders(
  response: Response,
  options: { methods: string; headers?: string; exposeHeaders?: string }
): Response {
  const headers = new Headers(response.headers)
  headers.set('access-control-allow-origin', '*')
  headers.set('access-control-allow-methods', options.methods)

  if (options.headers) {
    headers.set('access-control-allow-headers', options.headers)
  }

  if (options.exposeHeaders) {
    headers.set('access-control-expose-headers', options.exposeHeaders)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

const PUBLIC_CORS_OPTIONS = { methods: 'GET, HEAD, OPTIONS' } as const
const MCP_CORS_OPTIONS = {
  methods: 'POST, OPTIONS',
  headers: 'content-type, authorization, mcp-protocol-version',
  exposeHeaders: 'mcp-protocol-version',
} as const

async function computeWeakEtag(body: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body))
  let hex = ''
  for (let index = 0; index < 8; index += 1) {
    hex += digest[index]!.toString(16).padStart(2, '0')
  }
  return `W/"${hex}"`
}

function stripWeakPrefix(value: string): string {
  return value.startsWith('W/') ? value.slice(2) : value
}

function ifNoneMatchMatches(headerValue: string | null, etag: string | null): boolean {
  if (!headerValue || !etag) {
    return false
  }

  const trimmed = headerValue.trim()
  if (trimmed === '*') {
    return true
  }

  const normalizedEtag = stripWeakPrefix(etag.trim())
  return trimmed
    .split(',')
    .map((token) => token.trim())
    .some((token) => token.length > 0 && stripWeakPrefix(token) === normalizedEtag)
}

function asNotModifiedResponse(response: Response): Response {
  const headers = new Headers()
  for (const name of ['etag', 'cache-control', 'vary']) {
    const value = response.headers.get(name)
    if (value) {
      headers.set(name, value)
    }
  }
  for (const [name, value] of response.headers.entries()) {
    if (name.startsWith('access-control-')) {
      headers.set(name, value)
    }
  }

  return new Response(null, { status: 304, headers })
}

function asHeadResponse(response: Response): Response {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

async function handleApiRequest(
  request: Request,
  env: unknown,
  ctx: ExecutionContext
): Promise<Response> {
  const { pathname } = new URL(request.url)

  if (pathname === '/api/install/bootstrap') {
    if (request.method !== 'POST') {
      return methodNotAllowed('POST')
    }

    const bootstrapResponse = await handleBootstrapInstall(request, env)

    if (bootstrapResponse.ok) {
      const serviceIds = getRuntimeConfig(env).services.map((service) => service.id)
      await purgePublicRouteCache(new URL(request.url).origin, serviceIds)
    }

    return bootstrapResponse
  }

  if (pathname === '/api/install/test-notification') {
    if (request.method !== 'POST') {
      return methodNotAllowed('POST')
    }

    return handleTestNotification(request, env)
  }

  if (pathname === '/api/mcp') {
    if (request.method === 'OPTIONS') {
      return withCorsHeaders(
        new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } }),
        MCP_CORS_OPTIONS
      )
    }

    return withCorsHeaders(await handleMcpRequest(request, env), MCP_CORS_OPTIONS)
  }

  const heartbeatMatch = pathname.match(/^\/api\/heartbeat\/([^/]+)$/)
  if (heartbeatMatch?.[1]) {
    let serviceId: string
    try {
      serviceId = decodeURIComponent(heartbeatMatch[1])
    } catch {
      return Response.json({ error: 'Not Found' }, { status: 404 })
    }
    return handleHeartbeatPing(request, env, serviceId)
  }

  const route = resolvePublicRoute(pathname)

  if (!route) {
    return Response.json({ error: 'Not Found' }, { status: 404 })
  }

  const isPublicCorsRoute = pathname.startsWith('/api/public/')

  if (isPublicCorsRoute && request.method === 'OPTIONS') {
    return withCorsHeaders(new Response(null, { status: 204 }), PUBLIC_CORS_OPTIONS)
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const response = methodNotAllowed('GET, HEAD')
    return isPublicCorsRoute ? withCorsHeaders(response, PUBLIC_CORS_OPTIONS) : response
  }

  const cache = route.cache ? getDefaultCache() : undefined
  // Public handlers ignore query strings; normalize the key so arbitrary
  // query parameters cannot bypass the edge cache and multiply D1 reads.
  const cacheKey = cache
    ? new Request(`${new URL(request.url).origin}${pathname}`, { method: 'GET' })
    : undefined

  if (cache && cacheKey) {
    const cached = await readFromEdgeCache(cache, cacheKey)

    if (cached) {
      const responseWithCors = isPublicCorsRoute
        ? withCorsHeaders(cached, PUBLIC_CORS_OPTIONS)
        : cached
      if (ifNoneMatchMatches(request.headers.get('if-none-match'), cached.headers.get('etag'))) {
        return asNotModifiedResponse(responseWithCors)
      }
      return request.method === 'HEAD' ? asHeadResponse(responseWithCors) : responseWithCors
    }
  }

  const response = await route.handler(env)

  if (route.cache && response.ok) {
    const body = await response.arrayBuffer()
    const etag = await computeWeakEtag(body)
    const headers = new Headers(response.headers)
    headers.set('etag', etag)
    const responseWithEtag = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })

    if (cache && cacheKey) {
      storeInEdgeCache(cache, ctx, cacheKey, responseWithEtag)
    }

    const responseWithCors = isPublicCorsRoute
      ? withCorsHeaders(responseWithEtag, PUBLIC_CORS_OPTIONS)
      : responseWithEtag

    if (ifNoneMatchMatches(request.headers.get('if-none-match'), etag)) {
      return asNotModifiedResponse(responseWithCors)
    }

    return request.method === 'HEAD' ? asHeadResponse(responseWithCors) : responseWithCors
  }

  if (request.method === 'HEAD') {
    const headResponse = asHeadResponse(response)
    return isPublicCorsRoute ? withCorsHeaders(headResponse, PUBLIC_CORS_OPTIONS) : headResponse
  }

  return isPublicCorsRoute ? withCorsHeaders(response, PUBLIC_CORS_OPTIONS) : response
}

const worker = {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    try {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return withSecurityHeaders(await handleApiRequest(request, env, ctx))
      }

      const assets = getWorkerAssets(env)

      if (assets) {
        return withSecurityHeaders(await assets.fetch(request))
      }

      return withSecurityHeaders(new Response('Not found', { status: 404 }))
    } catch (error) {
      const requestId = crypto.randomUUID()

      emitObservabilityEvent('error', 'request.failed', {
        requestId,
        method: request.method,
        path: url.pathname,
        error: getObservabilityError(error),
      })

      return withSecurityHeaders(
        Response.json({ error: 'Internal Server Error', requestId }, { status: 500 })
      )
    }
  },
  async scheduled(
    _controller: ScheduledController,
    env: unknown,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      runScheduledChecks(env).catch((error) => {
        emitObservabilityEvent('error', 'scheduler.execution_failed', {
          error: getObservabilityError(error),
        })
      })
    )
  },
}

export default worker
