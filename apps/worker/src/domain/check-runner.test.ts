import { beforeEach, describe, expect, it, vi } from 'vitest'

import { runConfiguredCheck } from './check-runner'

describe('runConfiguredCheck', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('marks an HTTP check as up when the response matches expectations', async () => {
    const fetcher = vi.fn(async () => new Response('ok', { status: 200 }))

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: {
            status: [200],
            bodyIncludes: ['ok'],
          },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'up',
      reason: 'GET https://api.example.com/health -> 200',
    })

    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('forwards manual redirect mode so 302 responses can be asserted', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual')
      return new Response(null, { status: 302, headers: { location: 'https://login.example.com' } })
    }) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://app.example.com/',
          redirect: 'manual',
          expect: { status: [302] },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'up',
      reason: 'GET https://app.example.com/ -> 302',
    })
  })

  it('marks an HTTP check as down when the status code is unexpected', async () => {
    const fetcher = vi.fn(async () => new Response('ok', { status: 503 }))

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: {
            status: [200],
          },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Expected HTTP status 200 but received 503',
    })
  })

  it('marks an HTTP check as down when required body text is missing', async () => {
    const fetcher = vi.fn(async () => new Response('degraded', { status: 200 }))

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: {
            bodyIncludes: ['ok'],
          },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Expected response body to include "ok"',
    })
  })

  it('does not consume the response body when no body assertion is configured', async () => {
    const response = new Response('unused', { status: 200 })
    const bodyReader = vi.spyOn(response, 'text')
    const bodyCancel = vi.spyOn(response.body!, 'cancel')
    const fetcher = vi.fn(async () => response)

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: { status: [200] },
        },
        fetcher
      )
    ).resolves.toMatchObject({ status: 'up' })

    expect(bodyReader).not.toHaveBeenCalled()
    expect(bodyCancel).toHaveBeenCalledTimes(1)
  })

  it('cancels the response body on HTTP status mismatch', async () => {
    const response = new Response('service unavailable', { status: 503 })
    const bodyCancel = vi.spyOn(response.body!, 'cancel')
    const fetcher = vi.fn(async () => response)

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: { status: [200], bodyIncludes: ['ok'] },
        },
        fetcher
      )
    ).resolves.toMatchObject({ status: 'down' })

    expect(bodyCancel).toHaveBeenCalledTimes(1)
  })

  it('fails safely when an asserted response body exceeds the memory limit', async () => {
    const fetcher = vi.fn(async () => new Response('x'.repeat(64 * 1024 + 1), { status: 200 }))

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: { bodyIncludes: ['ok'] },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Response body exceeded 65536 byte limit',
    })
  })

  it('marks a TCP check as up when the socket opens successfully', async () => {
    const connectMock = vi.fn(() => ({
      opened: Promise.resolve({ remoteAddress: '203.0.113.10', localAddress: '198.51.100.5' }),
      close: vi.fn(async () => undefined),
    }))

    await expect(
      runConfiguredCheck(
        {
          type: 'tcp',
          target: 'redis.example.com:6379',
        },
        globalThis.fetch,
        connectMock
      )
    ).resolves.toMatchObject({
      status: 'up',
      reason: 'TCP redis.example.com:6379 connected',
    })
  })

  it('marks a TCP check as down when the socket connection fails', async () => {
    const connectMock = vi.fn(() => ({
      opened: Promise.reject(new Error('Connection refused')),
      close: vi.fn(async () => undefined),
    }))

    await expect(
      runConfiguredCheck(
        {
          type: 'tcp',
          target: 'redis.example.com:6379',
        },
        globalThis.fetch,
        connectMock
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Connection refused',
    })
  })

  it('routes proxied HTTP checks through the configured HTTPS probe endpoint and supports optional auth', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://probe.example.com/run')
      expect(init?.method).toBe('POST')
      expect(init?.headers).toEqual({
        'content-type': 'application/json',
        authorization: 'Bearer proxy-secret',
      })

      return Response.json({
        status: 'up',
        reason: 'GET https://api.example.com/health -> 200',
        latencyMs: 42,
      })
    }) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: {
            kind: 'proxy',
            target: 'https://probe.example.com/run',
          },
        },
        fetcher,
        undefined,
        undefined,
        'proxy-secret'
      )
    ).resolves.toMatchObject({
      status: 'up',
      latencyMs: 42,
      locationLabel: 'proxy',
    })
  })

  it('rejects non-HTTPS proxy probe targets', async () => {
    const fetcher = vi.fn() as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: {
            kind: 'proxy',
            target: 'http://probe.example.com/run',
          },
        },
        fetcher
      )
    ).resolves.toEqual({
      status: 'down',
      reason: 'Proxy probe target must be a valid HTTPS URL',
      locationLabel: 'proxy',
    })

    expect(fetcher).not.toHaveBeenCalled()
  })

  it('authenticates regional probes and applies the check timeout', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://probes.pulseflare.dev/run')
      expect(init?.method).toBe('POST')
      expect(init?.headers).toEqual({
        'content-type': 'application/json',
        authorization: 'Bearer probe-secret',
      })
      expect(init?.signal).toBeInstanceOf(AbortSignal)

      return Response.json({ status: 'up', reason: 'Probe completed', latencyMs: 55 })
    }) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          timeoutMs: 2500,
          probe: { kind: 'region', target: 'iad' },
        },
        fetcher,
        undefined,
        'https://probes.pulseflare.dev/run',
        'probe-secret'
      )
    ).resolves.toMatchObject({ status: 'up', latencyMs: 55, locationLabel: 'region:iad' })
  })

  it('rejects an unauthenticated regional probe configuration', async () => {
    const fetcher = vi.fn() as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: { kind: 'region', target: 'iad' },
        },
        fetcher,
        undefined,
        'https://probes.pulseflare.dev/run'
      )
    ).resolves.toEqual({
      status: 'down',
      reason: 'No shared remote probe token configured for region probe iad',
      locationLabel: 'region:iad',
    })

    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects malformed or oversized remote probe responses', async () => {
    const malformedFetcher = vi.fn(async () => Response.json({ status: 'up', reason: 'ok', latencyMs: -1 })) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: { kind: 'region', target: 'iad' },
        },
        malformedFetcher,
        undefined,
        'https://probes.pulseflare.dev/run',
        'probe-secret'
      )
    ).resolves.toEqual({
      status: 'down',
      reason: 'Remote probe returned an invalid status payload',
      locationLabel: 'region:iad',
    })

    const oversizedFetcher = vi.fn(async () => new Response('x'.repeat(64 * 1024 + 1))) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: { kind: 'region', target: 'iad' },
        },
        oversizedFetcher,
        undefined,
        'https://probes.pulseflare.dev/run',
        'probe-secret'
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Response body exceeded 65536 byte limit',
    })
  })

  it('routes regional checks through the shared remote probe endpoint', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://probes.pulseflare.dev/run')

      const payload = JSON.parse(String(init?.body)) as {
        probe: { kind: string; target?: string }
      }
      expect(payload.probe).toEqual({ kind: 'region', target: 'iad' })

      return Response.json({
        status: 'up',
        reason: 'GET https://api.example.com/health -> 200',
        latencyMs: 55,
      })
    }) as typeof fetch

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          probe: {
            kind: 'region',
            target: 'iad',
          },
        },
        fetcher,
        undefined,
        'https://probes.pulseflare.dev/run',
        'probe-secret'
      )
    ).resolves.toMatchObject({
      status: 'up',
      latencyMs: 55,
      locationLabel: 'region:iad',
    })
  })

  it('checks expected HTTP response headers and JSON fields', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'ok', meta: { version: 2 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: {
            headers: { 'content-type': 'application/json' },
            json: { status: 'ok', 'meta.version': 2 },
          },
        },
        fetcher
      )
    ).resolves.toMatchObject({ status: 'up' })

    await expect(
      runConfiguredCheck(
        {
          type: 'http',
          url: 'https://api.example.com/health',
          expect: {
            json: { 'meta.version': 3 },
          },
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'Expected JSON field "meta.version" to equal 3 but received 2',
    })
  })

  it('runs DNS checks via DoH and validates expected answers', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        Status: 0,
        Answer: [{ data: '93.184.216.34' }],
      })
    )

    await expect(
      runConfiguredCheck(
        {
          type: 'dns',
          hostname: 'example.com',
          recordType: 'A',
          expectIncludes: ['93.184.216.34'],
        },
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'up',
      reason: 'DNS example.com (A) -> 93.184.216.34',
    })

    const nxdomainFetcher = vi.fn(async () => Response.json({ Status: 3 }))
    await expect(
      runConfiguredCheck(
        {
          type: 'dns',
          hostname: 'missing.example.com',
        },
        nxdomainFetcher
      )
    ).resolves.toMatchObject({
      status: 'down',
      reason: 'DNS query for missing.example.com (A) failed with status 3',
    })
  })

  it('resolves secretHeaders into HTTP check headers and fails cleanly when missing', async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('ok'))

    const okResult = await runConfiguredCheck(
      {
        type: 'http',
        url: 'https://api.example.com/private',
        headers: { 'x-static': '1' },
        secretHeaders: {
          authorization: { secretName: 'API_TOKEN', prefix: 'Bearer ' },
          'x-api-key': { secretName: 'API_KEY' },
        },
      },
      fetcher,
      undefined,
      undefined,
      undefined,
      { API_TOKEN: 'tok-123', API_KEY: 'key-456' }
    )
    expect(okResult.status).toBe('up')
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({
      'x-static': '1',
      authorization: 'Bearer tok-123',
      'x-api-key': 'key-456',
    })

    const missingFetcher = vi.fn(async () => new Response('ok'))
    const missingResult = await runConfiguredCheck(
      {
        type: 'http',
        url: 'https://api.example.com/private',
        secretHeaders: {
          authorization: { secretName: 'MISSING_TOKEN', prefix: 'Bearer ' },
        },
      },
      missingFetcher,
      undefined,
      undefined,
      undefined,
      {}
    )
    expect(missingResult).toMatchObject({
      status: 'down',
      reason: 'Missing check secret: MISSING_TOKEN',
    })
    expect(missingFetcher).not.toHaveBeenCalled()
  })

  it('evaluates passive heartbeat checks against maxAgeMinutes', async () => {
    await expect(
      runConfiguredCheck(
        { type: 'heartbeat', maxAgeMinutes: 10 },
        globalThis.fetch,
        undefined,
        undefined,
        undefined,
        {},
        { lastHeartbeatAt: null, checkedAt: '2026-12-29T10:15:00.000Z' }
      )
    ).resolves.toMatchObject({ status: 'down', reason: 'No heartbeat received yet' })

    await expect(
      runConfiguredCheck(
        { type: 'heartbeat', maxAgeMinutes: 10 },
        globalThis.fetch,
        undefined,
        undefined,
        undefined,
        {},
        { lastHeartbeatAt: '2026-12-29T10:10:00.000Z', checkedAt: '2026-12-29T10:15:00.000Z' }
      )
    ).resolves.toMatchObject({ status: 'up', locationLabel: 'heartbeat' })

    await expect(
      runConfiguredCheck(
        { type: 'heartbeat', maxAgeMinutes: 10 },
        globalThis.fetch,
        undefined,
        undefined,
        undefined,
        {},
        { lastHeartbeatAt: '2026-12-29T10:00:00.000Z', checkedAt: '2026-12-29T10:15:00.000Z' }
      )
    ).resolves.toMatchObject({ status: 'down', locationLabel: 'heartbeat' })
  })
})
