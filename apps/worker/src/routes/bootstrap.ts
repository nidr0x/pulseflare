import { getBootstrapToken, getWorkerDatabase, getWorkerSecret } from '../config'
import { deliverNotification } from '../domain/notification-engine'
import { countServices, ensureBootstrapSchema, getRuntimeConfig, syncServices } from '../install'

const textEncoder = new TextEncoder()

/**
 * Compares two secrets in constant time by hashing both to a fixed 32-byte
 * digest so length differences do not short-circuit comparison.
 */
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

async function isAuthorizedBootstrapRequest(request: Request, env: unknown): Promise<boolean> {
  const expectedToken = getBootstrapToken(env)
  const authorization = request.headers.get('authorization')
  const providedToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined
  return Boolean(expectedToken && providedToken && (await constantTimeEqual(providedToken, expectedToken)))
}

export async function handleBootstrapInstall(request: Request, env: unknown): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'POST' },
    })
  }

  if (!(await isAuthorizedBootstrapRequest(request, env))) {
    return Response.json({ error: 'Unauthorized bootstrap request' }, { status: 401 })
  }

  const database = getWorkerDatabase(env)

  if (!database) {
    return Response.json({ error: 'Missing PULSEFLARE_D1 binding' }, { status: 500 })
  }

  const config = getRuntimeConfig(env)

  await ensureBootstrapSchema(database)

  const initialCount = await countServices(database)
  await syncServices(database, config)

  const totalServices = await countServices(database)

  return Response.json({
    created: initialCount === 0,
    seededServices: Math.max(0, totalServices - initialCount),
    totalServices,
  })
}

export async function handleTestNotification(request: Request, env: unknown): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'POST' },
    })
  }

  if (!(await isAuthorizedBootstrapRequest(request, env))) {
    return Response.json({ error: 'Unauthorized bootstrap request' }, { status: 401 })
  }

  let providerId: string | undefined
  try {
    const raw = await request.text()
    if (raw.trim().length > 0) {
      const body = JSON.parse(raw) as { providerId?: unknown }
      if (body.providerId !== undefined) {
        if (typeof body.providerId !== 'string' || body.providerId.trim().length === 0) {
          return Response.json({ error: 'Invalid providerId' }, { status: 400 })
        }
        providerId = body.providerId
      }
    }
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const config = getRuntimeConfig(env)
  const providers = providerId
    ? config.notifications.providers.filter((provider) => provider.id === providerId)
    : config.notifications.providers

  if (providerId && providers.length === 0) {
    return Response.json({ error: `Notification provider not found: ${providerId}` }, { status: 404 })
  }

  const occurredAt = new Date().toISOString()
  const payload = {
    event: 'incident_opened' as const,
    incidentId: 'test-notification',
    serviceId: 'pulseflare-test',
    serviceName: `${config.site.name} (Test)`,
    status: 'open' as const,
    impact: 'minor' as const,
    reason: 'Test notification triggered via /api/install/test-notification',
    occurredAt,
  }

  const results: Array<{ providerId: string; type: string; ok: boolean; error?: string }> = []

  for (const provider of providers) {
    const secrets: Record<string, string> = {}
    if (provider.secretName) {
      const value = getWorkerSecret(env, provider.secretName)
      if (value) {
        secrets[provider.secretName] = value
      }
    }

    try {
      await deliverNotification(provider, payload, globalThis.fetch, secrets)
      results.push({ providerId: provider.id, type: provider.type, ok: true })
    } catch (error) {
      results.push({
        providerId: provider.id,
        type: provider.type,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const allOk = results.every((result) => result.ok)
  return Response.json({ ok: allOk, results }, { status: allOk ? 200 : 502 })
}
