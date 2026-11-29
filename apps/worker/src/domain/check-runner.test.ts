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

  it('routes proxied HTTP checks through the configured probe endpoint', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://probe.example.com/run')
      expect(init?.method).toBe('POST')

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
        fetcher
      )
    ).resolves.toMatchObject({
      status: 'up',
      latencyMs: 42,
      locationLabel: expect.stringMatching(/^proxy:[0-9a-f]{16}$/),
    })
  })

  it('assigns a stable opaque location identity to each proxy target', async () => {
    const first = await runConfiguredCheck(
      {
        type: 'http',
        url: 'https://api.example.com/health',
        probe: { kind: 'proxy', target: 'https://probe.example.com/first?token=secret' },
      },
      vi.fn(async () => Response.json({ status: 'up', reason: 'ok' }))
    )
    const firstAgain = await runConfiguredCheck(
      {
        type: 'http',
        url: 'https://api.example.com/health',
        probe: { kind: 'proxy', target: 'https://probe.example.com/first?token=secret' },
      },
      vi.fn(async () => Response.json({ status: 'up', reason: 'ok' }))
    )
    const second = await runConfiguredCheck(
      {
        type: 'http',
        url: 'https://api.example.com/health',
        probe: { kind: 'proxy', target: 'https://probe.example.com/second?token=secret' },
      },
      vi.fn(async () => Response.json({ status: 'up', reason: 'ok' }))
    )

    expect(first.locationLabel).toBe(firstAgain.locationLabel)
    expect(second.locationLabel).not.toBe(first.locationLabel)
    expect(first.locationLabel).not.toContain('secret')
    expect(first.locationLabel).not.toContain('probe.example.com')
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
      status: 'unknown',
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
      status: 'unknown',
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
      status: 'unknown',
      reason: 'Response body exceeded 65536 byte limit',
    })
  })

  it('treats remote HTTP failures and transport errors as missing evidence', async () => {
    const check = {
      type: 'http' as const,
      url: 'https://api.example.com/health',
      probe: { kind: 'region' as const, target: 'iad' },
    }

    await expect(
      runConfiguredCheck(check, vi.fn(async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
        undefined, 'https://probes.pulseflare.dev/run', 'token')
    ).resolves.toMatchObject({ status: 'unknown', reason: 'Remote probe request failed with 401' })

    await expect(
      runConfiguredCheck(check, vi.fn(async () => { throw new Error('network timeout') }) as typeof fetch,
        undefined, 'https://probes.pulseflare.dev/run', 'token')
    ).resolves.toMatchObject({ status: 'unknown', reason: 'network timeout' })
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
})
