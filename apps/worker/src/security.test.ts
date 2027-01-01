import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { withSecurityHeaders } from './security'

describe('security response headers', () => {
  it('adds browser hardening headers without dropping existing headers', async () => {
    const response = withSecurityHeaders(
      new Response('ok', {
        headers: { 'cache-control': 'public, max-age=30' },
      })
    )

    const csp = response.headers.get('content-security-policy') ?? ''
    expect(response.headers.get('cache-control')).toBe('public, max-age=30')
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("style-src 'self'")
    expect(csp).toContain("font-src 'self'")
    expect(csp).not.toContain('fonts.googleapis.com')
    expect(csp).not.toContain('fonts.gstatic.com')
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(response.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains'
    )
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    await expect(response.text()).resolves.toBe('ok')
  })

  it('allows https images so externally hosted brand logos load', async () => {
    const response = withSecurityHeaders(new Response('ok'))

    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' data: https:")
  })

  it('restricts powerful browser features and cross-origin window access', async () => {
    const response = withSecurityHeaders(new Response('ok'))
    const policy = response.headers.get('permissions-policy') ?? ''

    expect(policy).toContain('camera=()')
    expect(policy).toContain('microphone=()')
    expect(policy).toContain('geolocation=()')
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin')
  })

  it('keeps static asset _headers aligned with worker security headers', () => {
    const headersPath = fileURLToPath(new URL('../../web/public/_headers', import.meta.url).toString())
    const raw = readFileSync(headersPath, 'utf8')
    const parsed = new Map<string, string>()

    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s+([^:]+):\s*(.+)$/)
      if (match) {
        parsed.set(match[1].trim().toLowerCase(), match[2].trim())
      }
    }

    const response = withSecurityHeaders(new Response('ok'))
    for (const name of [
      'content-security-policy',
      'cross-origin-opener-policy',
      'permissions-policy',
      'referrer-policy',
      'strict-transport-security',
      'x-content-type-options',
    ]) {
      expect(parsed.get(name)).toBe(response.headers.get(name))
    }
  })
})
