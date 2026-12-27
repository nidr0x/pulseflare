import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { inspectStatusConfig } from './check-config.mjs'

describe('inspectStatusConfig', () => {
  it('summarizes services, probe kinds, and required notification secrets', () => {
    const summary = inspectStatusConfig(
      {
        site: { name: 'Homelab Status' },
        services: [
          {
            id: 'api',
            name: 'API',
            checks: [
              { type: 'http', url: 'https://api.example.com' },
              { type: 'http', url: 'https://api.example.com', probe: { kind: 'region', target: 'iad' } },
              { type: 'http', url: 'https://api.example.com', probe: { kind: 'proxy', target: 'https://probe.example.com' } },
            ],
          },
        ],
        notifications: {
          providers: [
            { id: 'ops', type: 'webhook', url: 'https://hooks.example.com', secretName: 'OPS_TOKEN' },
            { id: 'ops-2', type: 'webhook', url: 'https://hooks2.example.com', secretName: 'OPS_TOKEN' },
            { id: 'alerts', type: 'webhook', url: 'https://alerts.example.com', secretName: 'ALERTS_TOKEN' },
          ],
        },
        maintenances: [],
      },
      { OPS_TOKEN: 'present' }
    )

    assert.equal(summary.siteName, 'Homelab Status')
    assert.equal(summary.servicesCount, 1)
    assert.deepEqual(summary.probes, { local: 1, region: 1, proxy: 1 })
    assert.equal(summary.requiresRemoteProbe, true)
    assert.deepEqual(summary.requiredSecrets, ['ALERTS_TOKEN', 'OPS_TOKEN'])
    assert.deepEqual(summary.missingEnv, [
      'PULSEFLARE_REMOTE_PROBE_URL',
      'PULSEFLARE_REMOTE_PROBE_TOKEN',
      'ALERTS_TOKEN',
    ])
  })

  it('rejects invalid config', () => {
    assert.throws(() => inspectStatusConfig({ site: { name: '' }, services: [], notifications: { providers: [] }, maintenances: [] }), /invalid site name/i)
  })

  it('warns when checks and providers approach the free subrequest limit or interval exceeds staleAfterMinutes', () => {
    const checks = Array.from({ length: 40 }, (_, index) => ({
      type: 'http',
      url: `https://svc-${index}.example.com`,
    }))
    const summary = inspectStatusConfig({
      site: { name: 'Large Status' },
      staleAfterMinutes: 5,
      services: [
        {
          id: 'bulk',
          name: 'Bulk',
          intervalMinutes: 10,
          checks,
        },
      ],
      notifications: {
        providers: [{ id: 'ops', type: 'webhook', url: 'https://hooks.example.com' }],
      },
      maintenances: [],
    })

    assert.equal(summary.totalChecks, 40)
    assert.equal(summary.totalProviders, 1)
    assert.equal(summary.warnings.length, 2)
    assert.match(summary.warnings[0], /intervalMinutes=10 >= staleAfterMinutes=5/)
    assert.match(summary.warnings[1], /50 subrequests/)
  })
})
