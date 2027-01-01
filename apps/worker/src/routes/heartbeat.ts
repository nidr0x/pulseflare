import { getHeartbeatToken, getWorkerDatabase, getWorkerSecret } from '../config'
import { getRuntimeConfig, syncServices } from '../install'
import { constantTimeEqual } from '../security'

export async function handleHeartbeatPing(
  request: Request,
  env: unknown,
  serviceId: string,
  now = new Date()
): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json(
      { error: 'Method Not Allowed' },
      { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } }
    )
  }

  const config = getRuntimeConfig(env)
  const service = config.services.find((entry) => entry.id === serviceId)
  const heartbeatCheck = service?.checks.find((check) => check.type === 'heartbeat')

  if (!service || !heartbeatCheck || heartbeatCheck.type !== 'heartbeat') {
    return Response.json(
      { error: 'Not Found' },
      { status: 404, headers: { 'cache-control': 'no-store' } }
    )
  }

  const expectedToken = heartbeatCheck.secretName
    ? getWorkerSecret(env, heartbeatCheck.secretName)
    : getHeartbeatToken(env)
  const authorization = request.headers.get('authorization')
  const providedToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined

  if (
    !expectedToken ||
    !providedToken ||
    !(await constantTimeEqual(providedToken, expectedToken))
  ) {
    return Response.json(
      { error: 'Unauthorized heartbeat request' },
      { status: 401, headers: { 'cache-control': 'no-store' } }
    )
  }

  const database = getWorkerDatabase(env)
  if (!database) {
    return Response.json(
      { error: 'Missing PULSEFLARE_D1 binding' },
      { status: 500, headers: { 'cache-control': 'no-store' } }
    )
  }

  const nowIso = now.toISOString()
  await syncServices(database, config)
  await database
    .prepare(
      `
        INSERT INTO service_status (
          service_id, current_status, latest_reason, checked_at, failing_since, failure_count, recovery_count, last_heartbeat_at
        ) VALUES (?, 'up', 'Heartbeat received', ?, NULL, 0, 1, ?)
        ON CONFLICT(service_id) DO UPDATE SET
          last_heartbeat_at = excluded.last_heartbeat_at
      `
    )
    .bind(service.id, nowIso, nowIso)
    .run()

  return Response.json(
    { ok: true, serviceId: service.id, receivedAt: nowIso },
    { headers: { 'cache-control': 'no-store' } }
  )
}
