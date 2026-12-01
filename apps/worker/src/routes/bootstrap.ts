import { getBootstrapToken, getWorkerDatabase } from '../config'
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

export async function handleBootstrapInstall(request: Request, env: unknown): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'POST' },
    })
  }

  const expectedToken = getBootstrapToken(env)
  const authorization = request.headers.get('authorization')
  const providedToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined

  if (!expectedToken || !providedToken || !(await constantTimeEqual(providedToken, expectedToken))) {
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
