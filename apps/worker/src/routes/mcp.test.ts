import { describe, expect, it } from 'vitest'

import { createMigrationBackedD1Database } from '../testing/sqlite-d1'
import { handleMcpRequest } from './mcp'

const NOW = new Date('2026-12-29T12:00:00.000Z')
const DAY = '2026-12-29'

function createSeededFixture() {
  const { database, raw: sqlite } = createMigrationBackedD1Database()

  sqlite
    .prepare(
      `INSERT INTO services (id, name, service_group, sort_order, is_active) VALUES (?, ?, ?, ?, 1)`
    )
    .run('api', 'Public API', 'Core', 0)
  sqlite
    .prepare(
      `INSERT INTO services (id, name, service_group, sort_order, is_active) VALUES (?, ?, ?, ?, 1)`
    )
    .run('web', 'Web App', 'Frontend', 1)
  sqlite
    .prepare(
      `INSERT INTO services (id, name, service_group, sort_order, is_active) VALUES (?, ?, ?, ?, 1)`
    )
    .run('db', 'Primary DB', 'Core', 2)

  sqlite
    .prepare(
      `INSERT INTO service_status (service_id, current_status, latest_reason, checked_at, failure_count, recovery_count)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run('api', 'up', 'ok', '2026-12-29T11:59:00.000Z', 0, 2)
  sqlite
    .prepare(
      `INSERT INTO service_status (service_id, current_status, latest_reason, checked_at, failure_count, recovery_count)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run('web', 'up', 'ok', '2026-12-29T11:59:00.000Z', 0, 2)
  sqlite
    .prepare(
      `INSERT INTO service_status (service_id, current_status, latest_reason, checked_at, failure_count, recovery_count)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run('db', 'down', 'timeout', '2026-12-29T11:59:00.000Z', 3, 0)

  sqlite
    .prepare(
      `INSERT INTO daily_check_rollups (service_id, day, location_label, up_count, down_count, last_latency_ms, last_latency_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run('api', DAY, 'region:iad', 100, 0, 42, '2026-12-29T11:59:00.000Z')
  sqlite
    .prepare(
      `INSERT INTO daily_check_rollups (service_id, day, location_label, up_count, down_count, last_latency_ms, last_latency_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run('web', DAY, 'local', 100, 0, 350, '2026-12-29T11:59:00.000Z')
  sqlite
    .prepare(
      `INSERT INTO daily_check_rollups (service_id, day, location_label, up_count, down_count, last_latency_ms, last_latency_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run('db', DAY, 'local', 80, 20, null, null)

  sqlite
    .prepare(
      `INSERT INTO incidents (id, service_id, status, impact, latest_reason, opened_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run('inc-1', 'db', 'open', 'major', 'timeout', '2026-12-29T11:50:00.000Z', null)
  sqlite
    .prepare(
      `INSERT INTO incidents (id, service_id, status, impact, latest_reason, opened_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'inc-2',
      'api',
      'resolved',
      'minor',
      '502',
      '2026-12-28T10:00:00.000Z',
      '2026-12-28T10:15:00.000Z'
    )

  sqlite
    .prepare(
      `INSERT INTO scheduler_runs (id, started_at, finished_at, status, services_checked, up_count, down_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'run-1',
      '2026-12-29T11:58:50.000Z',
      '2026-12-29T11:59:00.000Z',
      'succeeded',
      3,
      2,
      1
    )

  const env = {
    PULSEFLARE_D1: database,
    STATUS_CONFIG: {
      site: {
        name: 'Acme Status',
        description: 'System health',
      },
      staleAfterMinutes: 5,
      services: [
        {
          id: 'api',
          name: 'Public API',
          group: 'Core',
          checks: [{ type: 'http', url: 'https://api.example.com/health' }],
        },
        {
          id: 'web',
          name: 'Web App',
          group: 'Frontend',
          degradedThresholdMs: 250,
          checks: [{ type: 'http', url: 'https://web.example.com/health' }],
        },
        {
          id: 'db',
          name: 'Primary DB',
          group: 'Core',
          checks: [{ type: 'tcp', target: 'db.example.com:5432' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [
        {
          id: 'maint-active',
          title: 'Active DB patching',
          body: 'Rolling restart',
          start: '2026-12-29T11:30:00.000Z',
          end: '2026-12-29T12:30:00.000Z',
          services: ['db'],
        },
        {
          id: 'maint-upcoming',
          title: 'API gateway upgrade',
          body: 'Planned upgrade',
          start: '2026-12-30T02:00:00.000Z',
          end: '2026-12-30T03:00:00.000Z',
          services: ['api'],
        },
        {
          id: 'maint-done',
          title: 'Completed CDN purge',
          body: 'Finished',
          start: '2026-12-20T01:00:00.000Z',
          end: '2026-12-20T02:00:00.000Z',
          services: ['web'],
        },
      ],
    },
  }

  return { env, database, sqlite }
}

function mcpPost(
  body: unknown,
  headers: Record<string, string> = {}
): Request {
  const isRawString = typeof body === 'string'
  return new Request('https://status.example.com/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: isRawString ? body : JSON.stringify(body),
  })
}

async function callMcpTool(
  env: unknown,
  name: string,
  args: Record<string, unknown> = {}
) {
  const response = await handleMcpRequest(
    mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    env,
    NOW
  )
  const payload = (await response.json()) as {
    jsonrpc: '2.0'
    id: number
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean }
    error?: { code: number; message: string }
  }
  return { response, payload }
}

describe('POST /api/mcp', () => {
  it('handles initialize version negotiation, notifications, and ping', async () => {
    const { env } = createSeededFixture()

    const initSupported = await handleMcpRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
      env,
      NOW
    )
    expect(initSupported.status).toBe(200)
    expect(initSupported.headers.get('mcp-protocol-version')).toBe('2025-03-26')
    expect(initSupported.headers.get('cache-control')).toBe('no-store')
    const initBody = (await initSupported.json()) as {
      result: {
        protocolVersion: string
        capabilities: { tools: unknown; resources: unknown }
        serverInfo: { name: string }
      }
    }
    expect(initBody.result.protocolVersion).toBe('2025-03-26')
    expect(initBody.result.serverInfo.name).toBe('pulseflare')
    expect(initBody.result.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
    })

    const initFallback = await handleMcpRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      }),
      env,
      NOW
    )
    expect(initFallback.headers.get('mcp-protocol-version')).toBe('2025-06-18')
    const fallbackBody = (await initFallback.json()) as { result: { protocolVersion: string } }
    expect(fallbackBody.result.protocolVersion).toBe('2025-06-18')

    const notification = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      env,
      NOW
    )
    expect(notification.status).toBe(202)
    await expect(notification.text()).resolves.toBe('')

    const ping = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 'p1', method: 'ping' }),
      env,
      NOW
    )
    expect(ping.status).toBe(200)
    await expect(ping.json()).resolves.toEqual({
      jsonrpc: '2.0',
      id: 'p1',
      result: {},
    })
  })

  it('rejects unsupported HTTP methods, content types, and malformed JSON-RPC payloads', async () => {
    const { env } = createSeededFixture()

    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await handleMcpRequest(
        new Request('https://status.example.com/api/mcp', { method }),
        env,
        NOW
      )
      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
    }

    const wrongType = await handleMcpRequest(
      mcpPost('hello', { 'content-type': 'text/plain' }),
      env,
      NOW
    )
    expect(wrongType.status).toBe(415)

    const badJson = await handleMcpRequest(mcpPost('{not-json'), env, NOW)
    expect(badJson.status).toBe(400)
    await expect(badJson.json()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700 },
    })

    const emptyBatch = await handleMcpRequest(mcpPost([]), env, NOW)
    expect(emptyBatch.status).toBe(400)
    await expect(emptyBatch.json()).resolves.toMatchObject({
      error: { code: -32600 },
    })

    const primitiveBody = await handleMcpRequest(mcpPost(42), env, NOW)
    expect(primitiveBody.status).toBe(400)
    await expect(primitiveBody.json()).resolves.toMatchObject({
      error: { code: -32600 },
    })

    const badVersion = await handleMcpRequest(
      mcpPost({ jsonrpc: '1.0', id: 5, method: 'ping' }),
      env,
      NOW
    )
    expect(badVersion.status).toBe(200)
    await expect(badVersion.json()).resolves.toMatchObject({
      id: 5,
      error: { code: -32600 },
    })

    const unknownMethod = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 6, method: 'does/not/exist' }),
      env,
      NOW
    )
    expect(unknownMethod.status).toBe(200)
    await expect(unknownMethod.json()).resolves.toMatchObject({
      id: 6,
      error: { code: -32601 },
    })
  })

  it('supports JSON-RPC batch requests and notification-only batches', async () => {
    const { env } = createSeededFixture()

    const mixed = await handleMcpRequest(
      mcpPost([
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'unknown/method' },
      ]),
      env,
      NOW
    )
    expect(mixed.status).toBe(200)
    await expect(mixed.json()).resolves.toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found: unknown/method' } },
    ])

    const onlyNotifications = await handleMcpRequest(
      mcpPost([
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ]),
      env,
      NOW
    )
    expect(onlyNotifications.status).toBe(202)
  })

  it('lists and executes all six read-only status tools with filtering and validation', async () => {
    const { env } = createSeededFixture()

    const listRes = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      env,
      NOW
    )
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> }
    }
    expect(listBody.result.tools.map((t) => t.name)).toEqual([
      'get_status_summary',
      'list_services',
      'get_service',
      'list_incidents',
      'list_maintenance',
      'get_monitor_health',
    ])
    for (const tool of listBody.result.tools) {
      expect(tool.annotations.readOnlyHint).toBe(true)
    }

    // get_status_summary
    const summary = await callMcpTool(env, 'get_status_summary')
    expect(summary.payload.result?.isError).toBeUndefined()
    const summaryData = JSON.parse(summary.payload.result!.content[0]!.text) as {
      site: { name: string }
      summary: { status: string; upCount: number; downCount: number; totalCount: number }
    }
    expect(summaryData.site.name).toBe('Acme Status')
    expect(summaryData.summary).toMatchObject({
      status: 'degraded',
      upCount: 2,
      downCount: 1,
      totalCount: 3,
    })

    // list_services default (compact, no history arrays)
    const servicesCompact = await callMcpTool(env, 'list_services')
    const compactData = JSON.parse(servicesCompact.payload.result!.content[0]!.text) as {
      services: Array<Record<string, unknown>>
    }
    expect(compactData.services).toHaveLength(3)
    expect(compactData.services[0]).not.toHaveProperty('history')
    expect(compactData.services[0]).not.toHaveProperty('historyDays')

    // list_services filtered by group (case-insensitive) and includeHistory
    const coreServices = await callMcpTool(env, 'list_services', {
      group: 'core',
      status: 'outage',
      includeHistory: true,
    })
    const coreData = JSON.parse(coreServices.payload.result!.content[0]!.text) as {
      services: Array<{ id: string; history: string[]; historyDays: string[] }>
    }
    expect(coreData.services.map((s) => s.id)).toEqual(['db'])
    expect(coreData.services[0]!.history).toHaveLength(90)
    expect(coreData.services[0]!.historyDays).toHaveLength(90)

    // list_services degraded filter
    const degradedServices = await callMcpTool(env, 'list_services', { status: 'degraded' })
    const degradedData = JSON.parse(degradedServices.payload.result!.content[0]!.text) as {
      services: Array<{ id: string }>
    }
    expect(degradedData.services.map((s) => s.id)).toEqual(['web'])

    // get_service found
    const serviceDetail = await callMcpTool(env, 'get_service', { serviceId: 'db' })
    const detailData = JSON.parse(serviceDetail.payload.result!.content[0]!.text) as {
      service: { id: string; history: string[] }
      incidents: Array<{ id: string }>
    }
    expect(detailData.service.id).toBe('db')
    expect(detailData.service.history).toHaveLength(90)
    expect(detailData.incidents.map((i) => i.id)).toEqual(['inc-1'])

    // get_service not found
    const missingService = await callMcpTool(env, 'get_service', { serviceId: 'nope' })
    expect(missingService.payload.result?.isError).toBe(true)
    expect(missingService.payload.result?.content[0]!.text).toContain('Service not found: nope')
    expect(missingService.payload.result?.content[0]!.text).toContain('api, web, db')

    // list_incidents with filters and limit
    const incidents = await callMcpTool(env, 'list_incidents', {
      status: 'open',
      impact: 'major',
      serviceId: 'db',
      limit: 1,
    })
    const incidentsData = JSON.parse(incidents.payload.result!.content[0]!.text) as {
      incidents: Array<{ id: string }>
      totalMatching: number
    }
    expect(incidentsData.incidents.map((i) => i.id)).toEqual(['inc-1'])
    expect(incidentsData.totalMatching).toBe(1)

    // list_incidents clamps limits above max (50)
    const clampedIncidents = await callMcpTool(env, 'list_incidents', { limit: 100 })
    expect(clampedIncidents.payload.result?.isError).toBeUndefined()

    // list_maintenance with filters
    const maintenance = await callMcpTool(env, 'list_maintenance', {
      status: 'in_progress',
      serviceId: 'db',
    })
    const maintenanceData = JSON.parse(maintenance.payload.result!.content[0]!.text) as {
      maintenance: Array<{ id: string }>
    }
    expect(maintenanceData.maintenance.map((m) => m.id)).toEqual(['maint-active'])

    // get_monitor_health healthy
    const health = await callMcpTool(env, 'get_monitor_health')
    const healthData = JSON.parse(health.payload.result!.content[0]!.text) as {
      status: string
      lastRun: { id: string }
    }
    expect(healthData.status).toBe('ok')
    expect(healthData.lastRun.id).toBe('run-1')

    // get_monitor_health without DB binding
    const healthNoDb = await callMcpTool({ STATUS_CONFIG: env.STATUS_CONFIG }, 'get_monitor_health')
    const healthNoDbData = JSON.parse(healthNoDb.payload.result!.content[0]!.text) as {
      status: string
      diagnostics: { databaseBound: boolean }
    }
    expect(healthNoDbData.status).toBe('unknown')
    expect(healthNoDbData.diagnostics.databaseBound).toBe(false)

    // Invalid tool args return isError: true
    const invalidStatus = await callMcpTool(env, 'list_services', { status: 'broken' })
    expect(invalidStatus.payload.result?.isError).toBe(true)

    const invalidLimit = await callMcpTool(env, 'list_incidents', { limit: 0 })
    expect(invalidLimit.payload.result?.isError).toBe(true)

    const invalidMaint = await callMcpTool(env, 'list_maintenance', { status: 'invalid' })
    expect(invalidMaint.payload.result?.isError).toBe(true)

    // Unknown tool returns JSON-RPC -32602
    const unknownTool = await callMcpTool(env, 'delete_service')
    expect(unknownTool.payload.error?.code).toBe(-32602)
  })

  it('lists and reads static resources and service detail templates', async () => {
    const { env } = createSeededFixture()

    const listRes = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 1, method: 'resources/list' }),
      env,
      NOW
    )
    const listBody = (await listRes.json()) as {
      result: { resources: Array<{ uri: string }> }
    }
    expect(listBody.result.resources.map((r) => r.uri)).toEqual([
      'pulseflare://snapshot',
      'pulseflare://summary',
      'pulseflare://services',
      'pulseflare://incidents',
      'pulseflare://maintenance',
      'pulseflare://health',
    ])

    const templatesRes = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 2, method: 'resources/templates/list' }),
      env,
      NOW
    )
    const templatesBody = (await templatesRes.json()) as {
      result: { resourceTemplates: Array<{ uriTemplate: string }> }
    }
    expect(templatesBody.result.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
      'pulseflare://services/{serviceId}',
    ])

    for (const uri of [
      'pulseflare://snapshot',
      'pulseflare://summary',
      'pulseflare://services',
      'pulseflare://incidents',
      'pulseflare://maintenance',
      'pulseflare://health',
    ]) {
      const readRes = await handleMcpRequest(
        mcpPost({ jsonrpc: '2.0', id: uri, method: 'resources/read', params: { uri } }),
        env,
        NOW
      )
      const readBody = (await readRes.json()) as {
        result: { contents: Array<{ uri: string; mimeType: string; text: string }> }
      }
      expect(readBody.result.contents[0]!.uri).toBe(uri)
      expect(readBody.result.contents[0]!.mimeType).toBe('application/json')
      expect(() => JSON.parse(readBody.result.contents[0]!.text)).not.toThrow()
    }

    const serviceRead = await handleMcpRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 'svc',
        method: 'resources/read',
        params: { uri: 'pulseflare://services/api' },
      }),
      env,
      NOW
    )
    const serviceBody = (await serviceRead.json()) as {
      result: { contents: Array<{ text: string }> }
    }
    expect(JSON.parse(serviceBody.result.contents[0]!.text)).toMatchObject({
      service: { id: 'api', status: 'operational' },
    })

    const missingService = await handleMcpRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 'missing',
        method: 'resources/read',
        params: { uri: 'pulseflare://services/unknown-id' },
      }),
      env,
      NOW
    )
    await expect(missingService.json()).resolves.toMatchObject({
      id: 'missing',
      error: { code: -32002 },
    })

    const unknownUri = await handleMcpRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 'bad-uri',
        method: 'resources/read',
        params: { uri: 'pulseflare://nonexistent' },
      }),
      env,
      NOW
    )
    await expect(unknownUri.json()).resolves.toMatchObject({
      id: 'bad-uri',
      error: { code: -32002 },
    })
  })

  it('enforces PULSEFLARE_MCP_TOKEN bearer authentication only when configured', async () => {
    const { env } = createSeededFixture()
    const protectedEnv = { ...env, PULSEFLARE_MCP_TOKEN: 'mcp-secret-token' }

    const openRes = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      env,
      NOW
    )
    expect(openRes.status).toBe(200)

    const missingAuth = await handleMcpRequest(
      mcpPost({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      protectedEnv,
      NOW
    )
    expect(missingAuth.status).toBe(401)
    expect(missingAuth.headers.get('cache-control')).toBe('no-store')

    const wrongAuth = await handleMcpRequest(
      mcpPost(
        { jsonrpc: '2.0', id: 3, method: 'ping' },
        { authorization: 'Bearer wrong-token' }
      ),
      protectedEnv,
      NOW
    )
    expect(wrongAuth.status).toBe(401)

    const validAuth = await handleMcpRequest(
      mcpPost(
        { jsonrpc: '2.0', id: 4, method: 'ping' },
        { authorization: 'Bearer mcp-secret-token' }
      ),
      protectedEnv,
      NOW
    )
    expect(validAuth.status).toBe(200)
    await expect(validAuth.json()).resolves.toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: {},
    })
  })

  it('rejects oversized MCP request bodies with 413', async () => {
    const { env } = createSeededFixture()
    const oversized = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(65 * 1024) },
    })
    const response = await handleMcpRequest(
      new Request('https://status.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      }),
      env,
      NOW
    )

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ error: 'Payload Too Large' })
  })

  it('rejects JSON-RPC batches exceeding 10 requests with 400', async () => {
    const { env } = createSeededFixture()
    const batch = Array.from({ length: 11 }, (_, index) => ({
      jsonrpc: '2.0',
      id: index + 1,
      method: 'ping',
    }))
    const response = await handleMcpRequest(mcpPost(batch), env, NOW)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600 },
    })
  })
})
