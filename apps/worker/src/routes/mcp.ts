import { getMcpToken } from '../config'
import { constantTimeEqual } from '../security'
import {
  getHealthData,
  getPublicIncidentsData,
  getPublicMaintenanceData,
  getPublicServicesData,
  getPublicSnapshotData,
  getPublicSummaryData,
  type PublicMaintenanceStatus,
  type PublicServicePayload,
  type ServiceState,
} from './public'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const SERVER_INFO = {
  name: 'pulseflare',
  version: '0.1.0',
} as const

const JSON_RPC_PARSE_ERROR = -32700
const JSON_RPC_INVALID_REQUEST = -32600
const JSON_RPC_METHOD_NOT_FOUND = -32601
const JSON_RPC_INVALID_PARAMS = -32602
const MCP_RESOURCE_NOT_FOUND = -32002

const SERVICE_STATES = new Set<ServiceState>(['operational', 'degraded', 'outage', 'unknown'])
const INCIDENT_STATUSES = new Set<'open' | 'resolved'>(['open', 'resolved'])
const INCIDENT_IMPACTS = new Set<'minor' | 'major'>(['minor', 'major'])
const MAINTENANCE_STATUSES = new Set<PublicMaintenanceStatus>([
  'scheduled',
  'in_progress',
  'completed',
])

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const DEFAULT_INCIDENT_LIMIT = 20
const MAX_INCIDENT_LIMIT = 50
const MAX_MCP_BODY_BYTES = 64 * 1024
const MAX_MCP_BATCH_SIZE = 10
const SERVICE_RESOURCE_PREFIX = 'pulseflare://services/'

type JsonRpcId = string | number | null

type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string; data?: unknown } }

type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

const MCP_TOOLS = [
  {
    name: 'get_status_summary',
    description: 'Get the overall Pulseflare status summary and site metadata.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: 'list_services',
    description:
      'List monitored services with current status, uptime percentage, median latency, and locations.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['operational', 'degraded', 'outage', 'unknown'],
          description: 'Filter services by current status.',
        },
        group: {
          type: 'string',
          description: 'Filter services by group name (case-insensitive).',
        },
        includeHistory: {
          type: 'boolean',
          description: 'Include 90-day daily history arrays (defaults to false).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: 'get_service',
    description: 'Get detailed status and recent incidents for a single service by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: {
          type: 'string',
          description: 'Configured service identifier.',
        },
        includeHistory: {
          type: 'boolean',
          description: 'Include 90-day daily history arrays (defaults to true).',
        },
      },
      required: ['serviceId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: 'list_incidents',
    description: 'List recent incidents with optional status, impact, service, and limit filters.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['open', 'resolved'],
          description: 'Filter incidents by status.',
        },
        impact: {
          type: 'string',
          enum: ['minor', 'major'],
          description: 'Filter incidents by impact level.',
        },
        serviceId: {
          type: 'string',
          description: 'Filter incidents affecting a specific service ID.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_INCIDENT_LIMIT,
          description: `Maximum number of incidents to return (defaults to ${DEFAULT_INCIDENT_LIMIT}, max ${MAX_INCIDENT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: 'list_maintenance',
    description: 'List scheduled, active, and recent completed maintenance windows.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['scheduled', 'in_progress', 'completed'],
          description: 'Filter maintenance windows by status.',
        },
        serviceId: {
          type: 'string',
          description: 'Filter maintenance windows affecting a specific service ID.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: 'get_monitor_health',
    description: 'Get Pulseflare scheduler and notification outbox health diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
] as const

const MCP_RESOURCES = [
  {
    uri: 'pulseflare://snapshot',
    name: 'Status Snapshot',
    description: 'Full public status snapshot including product metadata, summary, services, incidents, and maintenance.',
    mimeType: 'application/json',
  },
  {
    uri: 'pulseflare://summary',
    name: 'Status Summary',
    description: 'Site metadata and overall status summary counts.',
    mimeType: 'application/json',
  },
  {
    uri: 'pulseflare://services',
    name: 'Services',
    description: 'All monitored services with current status and 90-day uptime history.',
    mimeType: 'application/json',
  },
  {
    uri: 'pulseflare://incidents',
    name: 'Incidents',
    description: 'Recent incidents alongside site metadata and maintenance windows.',
    mimeType: 'application/json',
  },
  {
    uri: 'pulseflare://maintenance',
    name: 'Maintenance',
    description: 'Active, upcoming, and recent completed maintenance windows.',
    mimeType: 'application/json',
  },
  {
    uri: 'pulseflare://health',
    name: 'Monitor Health',
    description: 'Scheduler run status and notification outbox health diagnostics.',
    mimeType: 'application/json',
  },
] as const

const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'pulseflare://services/{serviceId}',
    name: 'Service Status Detail',
    description: 'Detailed status and recent incidents for a single monitored service.',
    mimeType: 'application/json',
  },
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSupportedProtocolVersion(value: string): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value)
}

function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function toolSuccess(data: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  }
}

function toolError(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  }
}

function shapeService(service: PublicServicePayload, includeHistory: boolean) {
  if (includeHistory) {
    return service
  }

  const {
    history: _history,
    historyDays: _historyDays,
    latencyHistory: _latencyHistory,
    ...compact
  } = service
  return compact
}

async function isAuthorizedMcpRequest(request: Request, env: unknown): Promise<boolean> {
  const expectedToken = getMcpToken(env)
  if (!expectedToken) {
    return true
  }

  const authorization = request.headers.get('authorization')
  const providedToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined
  return Boolean(providedToken && (await constantTimeEqual(providedToken, expectedToken)))
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  env: unknown,
  now: Date
): Promise<{ ok: true; result: McpToolResult } | { ok: false; code: number; message: string }> {
  switch (name) {
    case 'get_status_summary': {
      const { product, summary } = await getPublicSummaryData(env, now)
      return { ok: true, result: toolSuccess({ site: product, summary }) }
    }

    case 'list_services': {
      const { status, group, includeHistory = false } = args

      if (status !== undefined && (typeof status !== 'string' || !SERVICE_STATES.has(status as ServiceState))) {
        return {
          ok: true,
          result: toolError(
            'Invalid "status" argument. Expected one of: operational, degraded, outage, unknown.'
          ),
        }
      }

      if (group !== undefined && typeof group !== 'string') {
        return { ok: true, result: toolError('Invalid "group" argument. Expected a string.') }
      }

      if (typeof includeHistory !== 'boolean') {
        return {
          ok: true,
          result: toolError('Invalid "includeHistory" argument. Expected a boolean.'),
        }
      }

      const normalizedGroup = group?.trim().toLowerCase()
      const allServices = await getPublicServicesData(env, now)
      const filtered = allServices
        .filter((service) => (status ? service.status === status : true))
        .filter((service) =>
          normalizedGroup ? (service.group ?? '').toLowerCase() === normalizedGroup : true
        )
        .map((service) => shapeService(service, includeHistory))

      return { ok: true, result: toolSuccess({ services: filtered }) }
    }

    case 'get_service': {
      const { serviceId, includeHistory = true } = args

      if (typeof serviceId !== 'string' || serviceId.trim().length === 0) {
        return {
          ok: true,
          result: toolError('Invalid "serviceId" argument. Expected a non-empty string.'),
        }
      }

      if (typeof includeHistory !== 'boolean') {
        return {
          ok: true,
          result: toolError('Invalid "includeHistory" argument. Expected a boolean.'),
        }
      }

      const [services, incidentsData] = await Promise.all([
        getPublicServicesData(env, now),
        getPublicIncidentsData(env, now),
      ])
      const match = services.find((service) => service.id === serviceId)

      if (!match) {
        const available = services.map((service) => service.id).join(', ') || 'none'
        return {
          ok: true,
          result: toolError(`Service not found: ${serviceId}. Available services: ${available}.`),
        }
      }

      const incidents = incidentsData.incidents.filter((incident) =>
        incident.services.includes(serviceId)
      )
      return {
        ok: true,
        result: toolSuccess({
          service: shapeService(match, includeHistory),
          incidents,
        }),
      }
    }

    case 'list_incidents': {
      const { status, impact, serviceId, limit = DEFAULT_INCIDENT_LIMIT } = args

      if (
        status !== undefined &&
        (typeof status !== 'string' || !INCIDENT_STATUSES.has(status as 'open' | 'resolved'))
      ) {
        return {
          ok: true,
          result: toolError('Invalid "status" argument. Expected one of: open, resolved.'),
        }
      }

      if (
        impact !== undefined &&
        (typeof impact !== 'string' || !INCIDENT_IMPACTS.has(impact as 'minor' | 'major'))
      ) {
        return {
          ok: true,
          result: toolError('Invalid "impact" argument. Expected one of: minor, major.'),
        }
      }

      if (serviceId !== undefined && typeof serviceId !== 'string') {
        return { ok: true, result: toolError('Invalid "serviceId" argument. Expected a string.') }
      }

      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
        return {
          ok: true,
          result: toolError(
            `Invalid "limit" argument. Expected a positive integer (max ${MAX_INCIDENT_LIMIT}).`
          ),
        }
      }

      const clampedLimit = Math.min(limit, MAX_INCIDENT_LIMIT)
      const { incidents } = await getPublicIncidentsData(env, now)
      const matching = incidents
        .filter((incident) => (status ? incident.status === status : true))
        .filter((incident) => (impact ? incident.impact === impact : true))
        .filter((incident) => (serviceId ? incident.services.includes(serviceId) : true))

      return {
        ok: true,
        result: toolSuccess({
          incidents: matching.slice(0, clampedLimit),
          totalMatching: matching.length,
        }),
      }
    }

    case 'list_maintenance': {
      const { status, serviceId } = args

      if (
        status !== undefined &&
        (typeof status !== 'string' ||
          !MAINTENANCE_STATUSES.has(status as PublicMaintenanceStatus))
      ) {
        return {
          ok: true,
          result: toolError(
            'Invalid "status" argument. Expected one of: scheduled, in_progress, completed.'
          ),
        }
      }

      if (serviceId !== undefined && typeof serviceId !== 'string') {
        return { ok: true, result: toolError('Invalid "serviceId" argument. Expected a string.') }
      }

      const maintenance = getPublicMaintenanceData(env, now)
        .filter((entry) => (status ? entry.status === status : true))
        .filter((entry) => (serviceId ? entry.services.includes(serviceId) : true))

      return { ok: true, result: toolSuccess({ maintenance }) }
    }

    case 'get_monitor_health': {
      const { body } = await getHealthData(env, now)
      return { ok: true, result: toolSuccess(body) }
    }

    default:
      return { ok: false, code: JSON_RPC_INVALID_PARAMS, message: `Unknown tool: ${name}` }
  }
}

async function readResource(
  uri: string,
  env: unknown,
  now: Date
): Promise<{ ok: true; data: unknown } | { ok: false; code: number; message: string }> {
  switch (uri) {
    case 'pulseflare://snapshot':
      return { ok: true, data: await getPublicSnapshotData(env, now) }
    case 'pulseflare://summary':
      return { ok: true, data: await getPublicSummaryData(env, now) }
    case 'pulseflare://services':
      return { ok: true, data: { services: await getPublicServicesData(env, now) } }
    case 'pulseflare://incidents':
      return { ok: true, data: await getPublicIncidentsData(env, now) }
    case 'pulseflare://maintenance':
      return { ok: true, data: { maintenance: getPublicMaintenanceData(env, now) } }
    case 'pulseflare://health':
      return { ok: true, data: (await getHealthData(env, now)).body }
    default:
      break
  }

  if (uri.startsWith(SERVICE_RESOURCE_PREFIX)) {
    let serviceId: string
    try {
      serviceId = decodeURIComponent(uri.slice(SERVICE_RESOURCE_PREFIX.length))
    } catch {
      return { ok: false, code: MCP_RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}` }
    }

    if (!serviceId || serviceId.includes('/')) {
      return { ok: false, code: MCP_RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}` }
    }

    const [services, incidentsData] = await Promise.all([
      getPublicServicesData(env, now),
      getPublicIncidentsData(env, now),
    ])
    const service = services.find((entry) => entry.id === serviceId)

    if (!service) {
      return { ok: false, code: MCP_RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}` }
    }

    const incidents = incidentsData.incidents.filter((incident) =>
      incident.services.includes(serviceId)
    )
    return { ok: true, data: { service, incidents } }
  }

  return { ok: false, code: MCP_RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}` }
}

async function handleJsonRpcMessage(
  message: unknown,
  env: unknown,
  now: Date
): Promise<{ response: JsonRpcResponse | null; negotiatedVersion?: string }> {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    const rawId = isRecord(message) && Object.hasOwn(message, 'id') ? message.id : null
    const id: JsonRpcId =
      typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null
    return { response: jsonRpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request') }
  }

  const isNotification = !Object.hasOwn(message, 'id')
  const rawId = message.id
  if (!isNotification && typeof rawId !== 'string' && typeof rawId !== 'number' && rawId !== null) {
    return { response: jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request') }
  }
  const id: JsonRpcId = isNotification ? null : (rawId as JsonRpcId)

  if (isNotification) {
    return { response: null }
  }

  const { method, params } = message

  switch (method) {
    case 'initialize': {
      const requestedVersion =
        isRecord(params) && typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : undefined
      const protocolVersion =
        requestedVersion && isSupportedProtocolVersion(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION

      return {
        negotiatedVersion: protocolVersion,
        response: jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions:
            'Read-only Pulseflare status server. Use tools or pulseflare:// resources to inspect service health, uptime, incidents, maintenance windows, and monitor diagnostics.',
        }),
      }
    }

    case 'ping':
      return { response: jsonRpcResult(id, {}) }

    case 'tools/list':
      return { response: jsonRpcResult(id, { tools: MCP_TOOLS }) }

    case 'tools/call': {
      if (!isRecord(params) || typeof params.name !== 'string') {
        return {
          response: jsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: tool "name" is required'),
        }
      }

      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        return {
          response: jsonRpcError(
            id,
            JSON_RPC_INVALID_PARAMS,
            'Invalid params: tool "arguments" must be an object'
          ),
        }
      }

      const outcome = await callTool(params.name, params.arguments ?? {}, env, now)
      if (!outcome.ok) {
        return { response: jsonRpcError(id, outcome.code, outcome.message) }
      }

      return { response: jsonRpcResult(id, outcome.result) }
    }

    case 'resources/list':
      return { response: jsonRpcResult(id, { resources: MCP_RESOURCES }) }

    case 'resources/templates/list':
      return { response: jsonRpcResult(id, { resourceTemplates: MCP_RESOURCE_TEMPLATES }) }

    case 'resources/read': {
      if (!isRecord(params) || typeof params.uri !== 'string' || params.uri.length === 0) {
        return {
          response: jsonRpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: resource "uri" is required'),
        }
      }

      const outcome = await readResource(params.uri, env, now)
      if (!outcome.ok) {
        return { response: jsonRpcError(id, outcome.code, outcome.message) }
      }

      return {
        response: jsonRpcResult(id, {
          contents: [
            {
              uri: params.uri,
              mimeType: 'application/json',
              text: JSON.stringify(outcome.data, null, 2),
            },
          ],
        }),
      }
    }

    default:
      return {
        response: jsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`),
      }
  }
}

export async function handleMcpRequest(
  request: Request,
  env: unknown,
  now = new Date()
): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json(
      { error: 'Method Not Allowed' },
      {
        status: 405,
        headers: {
          allow: 'POST',
          'cache-control': 'no-store',
        },
      }
    )
  }

  if (!(await isAuthorizedMcpRequest(request, env))) {
    return Response.json(
      { error: 'Unauthorized MCP request' },
      {
        status: 401,
        headers: { 'cache-control': 'no-store' },
      }
    )
  }

  const contentType = request.headers.get('content-type')
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    return Response.json(
      { error: 'Content-Type must be application/json' },
      {
        status: 415,
        headers: { 'cache-control': 'no-store' },
      }
    )
  }

  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > MAX_MCP_BODY_BYTES) {
    return Response.json(
      { error: 'Payload Too Large' },
      {
        status: 413,
        headers: { 'cache-control': 'no-store' },
      }
    )
  }

  const rawBody = await request.text()
  if (new TextEncoder().encode(rawBody).byteLength > MAX_MCP_BODY_BYTES) {
    return Response.json(
      { error: 'Payload Too Large' },
      {
        status: 413,
        headers: { 'cache-control': 'no-store' },
      }
    )
  }

  let payload: unknown
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return Response.json(jsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error'), {
      status: 400,
      headers: { 'cache-control': 'no-store' },
    })
  }

  const isBatch = Array.isArray(payload)
  if (Array.isArray(payload) && payload.length === 0) {
    return Response.json(jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request'), {
      status: 400,
      headers: { 'cache-control': 'no-store' },
    })
  }

  if (Array.isArray(payload) && payload.length > MAX_MCP_BATCH_SIZE) {
    return Response.json(
      jsonRpcError(
        null,
        JSON_RPC_INVALID_REQUEST,
        `Batch size exceeds maximum of ${MAX_MCP_BATCH_SIZE} requests`
      ),
      {
        status: 400,
        headers: { 'cache-control': 'no-store' },
      }
    )
  }

  if (!Array.isArray(payload) && !isRecord(payload)) {
    return Response.json(jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request'), {
      status: 400,
      headers: { 'cache-control': 'no-store' },
    })
  }

  const messages: unknown[] = Array.isArray(payload) ? payload : [payload]
  const incomingVersion = request.headers.get('mcp-protocol-version')
  let responseProtocolVersion =
    incomingVersion && isSupportedProtocolVersion(incomingVersion)
      ? incomingVersion
      : DEFAULT_PROTOCOL_VERSION

  const responses: JsonRpcResponse[] = []
  for (const message of messages) {
    const { response, negotiatedVersion } = await handleJsonRpcMessage(message, env, now)
    if (negotiatedVersion) {
      responseProtocolVersion = negotiatedVersion
    }
    if (response !== null) {
      responses.push(response)
    }
  }

  if (responses.length === 0) {
    return new Response(null, {
      status: 202,
      headers: { 'cache-control': 'no-store' },
    })
  }

  return Response.json(isBatch ? responses : responses[0], {
    status: 200,
    headers: {
      'cache-control': 'no-store',
      'mcp-protocol-version': responseProtocolVersion,
    },
  })
}
