import { describe, expect, it } from 'vitest'

import { defineStatusConfig, parseStatusConfig } from './config.ts'

describe('status config', () => {
  it('accepts a service with an http check', () => {
    const config = defineStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          group: 'Core',
          checks: [{ type: 'http', url: 'https://api.example.com/health', method: 'GET' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parseStatusConfig(config).services).toHaveLength(1)
  })

  it('accepts reliability thresholds and retention settings', () => {
    const config = defineStatusConfig({
      site: { name: 'Acme Status' },
      staleAfterMinutes: 5,
      retentionDays: 90,
      services: [
        {
          id: 'api',
          name: 'API',
          failureThreshold: 2,
          recoveryThreshold: 2,
          checks: [{ type: 'http', url: 'https://api.example.com/health' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parseStatusConfig(config)).toMatchObject({ staleAfterMinutes: 5, retentionDays: 90 })
  })

  it('accepts a regional majority policy and configured incident impact', () => {
    const config = defineStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          failurePolicy: 'majority',
          impact: 'major',
          checks: [{ type: 'http', url: 'https://api.example.com', probe: { kind: 'region', target: 'iad' } }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parseStatusConfig(config).services[0]).toMatchObject({ failurePolicy: 'majority', impact: 'major' })
  })

  it('rejects unsupported service failure policies and incident impacts', () => {
    const service = {
      id: 'api',
      name: 'API',
      checks: [{ type: 'http', url: 'https://api.example.com' }],
    }

    for (const invalid of [{ failurePolicy: 'best-effort' }, { impact: 'critical' }]) {
      expect(() =>
        parseStatusConfig({
          site: { name: 'Acme Status' },
          services: [{ ...service, ...invalid }],
          notifications: { providers: [] },
          maintenances: [],
        })
      ).toThrow(/invalid service api/i)
    }
  })

  it('rejects duplicate service ids', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          { id: 'api', name: 'API A', checks: [{ type: 'http', url: 'https://a.dev' }] },
          { id: 'api', name: 'API B', checks: [{ type: 'http', url: 'https://b.dev' }] },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/duplicate service id/i)
  })

  it('rejects services without checks', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [] }],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid service api checks/i)
  })

  it('rejects blank site names', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: '   ' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid site name/i)
  })

  it('accepts tcp checks with probes', () => {
    const config = defineStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'tcp-api',
          name: 'TCP API',
          checks: [
            {
              type: 'tcp',
              target: 'tcp.example.com:443',
              probe: { kind: 'region', target: 'iad' },
            },
          ],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parseStatusConfig(config).services).toHaveLength(1)
  })

  it('rejects invalid notification provider shapes', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: {
          providers: [{ id: 'pager', type: 'email', url: 'https://hooks.example.com' }],
        },
        maintenances: [],
      })
    ).toThrow(/invalid notification provider 0 type/i)
  })

  it('rejects non-http notification URLs', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: {
          providers: [{ id: 'pager', type: 'webhook', url: 'file:///tmp/hook' }],
        },
        maintenances: [],
      })
    ).toThrow(/invalid notification provider 0 url/i)
  })

  it('rejects maintenance service references that do not exist', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [
          {
            id: 'maint-1',
            title: 'Database migration',
            body: 'Short maintenance window',
            start: '2026-04-18T10:00:00Z',
            services: ['missing-service'],
          },
        ],
      })
    ).toThrow(/invalid maintenance 0 service reference/i)
  })

  it('rejects invalid provider body templates', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: {
          providers: [
            {
              id: 'pager',
              type: 'webhook',
              url: 'https://hooks.example.com',
              bodyTemplate: [],
            },
          ],
        },
        maintenances: [],
      })
    ).toThrow(/invalid notification provider 0 bodytemplate/i)
  })

  it('rejects null grace period minutes', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: {
          gracePeriodMinutes: null,
          providers: [],
        },
        maintenances: [],
      })
    ).toThrow(/invalid notifications grace period/i)
  })

  it('rejects maintenance windows whose end is not after start', () => {
    const base = {
      site: { name: 'Acme Status' },
      services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
      notifications: { providers: [] },
      maintenances: [],
    }

    expect(() =>
      parseStatusConfig({
        ...base,
        maintenances: [
          {
            id: 'm-1',
            title: 'Redis upgrade',
            body: 'Short window.',
            start: 'not-a-date',
            services: ['api'],
          },
        ],
      })
    ).toThrow(/invalid maintenance 0 start date/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        maintenances: [
          {
            id: 'm-1',
            title: 'Redis upgrade',
            body: 'Short window.',
            start: '2026-04-25T10:00:00.000Z',
            end: 'earlier-than-parseable',
            services: ['api'],
          },
        ],
      })
    ).toThrow(/invalid maintenance 0 end date/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        maintenances: [
          {
            id: 'm-1',
            title: 'Redis upgrade',
            body: 'Short window.',
            start: '2026-04-25T10:00:00.000Z',
            end: '2026-04-25T09:00:00.000Z',
            services: ['api'],
          },
        ],
      })
    ).toThrow(/invalid maintenance 0 end before start/i)
  })

  it('rejects duplicate maintenance ids', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [
          { id: 'm-1', title: 'A', body: 'A body', start: '2026-04-25T10:00:00.000Z', services: ['api'] },
          { id: 'm-1', title: 'B', body: 'B body', start: '2026-04-26T10:00:00.000Z', services: ['api'] },
        ],
      })
    ).toThrow(/duplicate maintenance id: m-1/i)
  })

  it('rejects duplicate notification provider ids', () => {
    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: {
          providers: [
            { id: 'ops', type: 'webhook', url: 'https://hooks.example.com' },
            { id: 'ops', type: 'webhook', url: 'https://hooks2.example.com' },
          ],
        },
        maintenances: [],
      })
    ).toThrow(/duplicate notification provider id: ops/i)
  })

  it('rejects invalid HTTP check URLs, out-of-range timeouts, and non-HTTP status codes', () => {
    const base = {
      site: { name: 'Acme Status' },
      notifications: { providers: [] },
      maintenances: [],
    }

    expect(() =>
      parseStatusConfig({
        ...base,
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'not-a-url' }] }],
      })
    ).toThrow(/invalid service api check 0 url/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'ftp://api.example.com' }] }],
      })
    ).toThrow(/invalid service api check 0 url/i)

    for (const timeoutMs of [0, -1, 30_001]) {
      expect(() =>
        parseStatusConfig({
          ...base,
          services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev', timeoutMs }] }],
        })
      ).toThrow(/invalid service api check 0 timeoutMs/i)
    }

    for (const status of [99, 600]) {
      expect(() =>
        parseStatusConfig({
          ...base,
          services: [
            { id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev', expect: { status: [status] } }] },
          ],
        })
      ).toThrow(/invalid service api check 0 expect status/i)
    }
  })

  it('rejects malformed TCP targets and incomplete region or proxy probes', () => {
    const base = {
      site: { name: 'Acme Status' },
      notifications: { providers: [] },
      maintenances: [],
    }

    for (const target of ['redis.example.com', 'redis.example.com:0', 'redis.example.com:70000']) {
      expect(() =>
        parseStatusConfig({
          ...base,
          services: [{ id: 'redis', name: 'Redis', checks: [{ type: 'tcp', target }] }],
        })
      ).toThrow(/invalid service redis check 0 target/i)
    }

    expect(() =>
      parseStatusConfig({
        ...base,
        services: [
          { id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev', probe: { kind: 'region' } }] },
        ],
      })
    ).toThrow(/invalid service api check 0 probe target/i)

    for (const probeTarget of [undefined, 'http://probe.example.com/run']) {
      expect(() =>
        parseStatusConfig({
          ...base,
          services: [
            {
              id: 'api',
              name: 'API',
              checks: [{ type: 'http', url: 'https://a.dev', probe: { kind: 'proxy', target: probeTarget } }],
            },
          ],
        })
      ).toThrow(/invalid service api check 0 probe target/i)
    }
  })

  it('accepts native discord, slack, telegram, and ntfy providers with minImpact', () => {
    const parsed = parseStatusConfig({
      site: { name: 'Acme Status' },
      services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
      notifications: {
        providers: [
          {
            id: 'discord-ops',
            type: 'discord',
            secretName: 'DISCORD_WEBHOOK_URL',
            username: 'Pulseflare',
            minImpact: 'minor',
          },
          {
            id: 'slack-ops',
            type: 'slack',
            webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
            channel: '#alerts',
          },
          {
            id: 'tg-ops',
            type: 'telegram',
            chatId: '-1001234567890',
            secretName: 'TELEGRAM_BOT_TOKEN',
            minImpact: 'major',
          },
          {
            id: 'ntfy-ops',
            type: 'ntfy',
            topic: 'homelab-alerts',
            serverUrl: 'https://ntfy.example.com',
            priority: 'urgent',
            tags: ['warning'],
          },
        ],
      },
      maintenances: [],
    })

    expect(parsed.notifications.providers).toHaveLength(4)
  })

  it('rejects invalid native notification providers', () => {
    const base = {
      site: { name: 'Acme Status' },
      services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
      maintenances: [],
    }

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 'd1', type: 'discord' }],
        },
      })
    ).toThrow(/discord requires webhookUrl or secretName/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 's1', type: 'slack' }],
        },
      })
    ).toThrow(/slack requires webhookUrl or secretName/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 't1', type: 'telegram', chatId: '123' }],
        },
      })
    ).toThrow(/telegram requires botToken or secretName/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 'n1', type: 'ntfy', topic: 'alerts', priority: 'invalid' }],
        },
      })
    ).toThrow(/invalid notification provider 0 priority/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [
            { id: 'w1', type: 'webhook', url: 'https://hooks.example.com', minImpact: 'critical' },
          ],
        },
      })
    ).toThrow(/invalid notification provider 0 minImpact/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 'd1', type: 'discord', webhookUrl: 'http://discord.com/api/webhooks/1/a' }],
        },
      })
    ).toThrow(/invalid notification provider 0 webhookUrl/i)

    expect(() =>
      parseStatusConfig({
        ...base,
        notifications: {
          providers: [{ id: 's1', type: 'slack', webhookUrl: 'http://hooks.slack.com/services/1/2/3' }],
        },
      })
    ).toThrow(/invalid notification provider 0 webhookUrl/i)

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status', url: 'not-a-url' },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid site url/i)
  })

  it('validates degradedThresholdMs as a positive integer', () => {
    const parsed = parseStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          degradedThresholdMs: 500,
          checks: [{ type: 'http', url: 'https://a.dev' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parsed.services[0]?.degradedThresholdMs).toBe(500)

    for (const degradedThresholdMs of [0, -10, 12.5]) {
      expect(() =>
        parseStatusConfig({
          site: { name: 'Acme Status' },
          services: [
            {
              id: 'api',
              name: 'API',
              degradedThresholdMs,
              checks: [{ type: 'http', url: 'https://a.dev' }],
            },
          ],
          notifications: { providers: [] },
          maintenances: [],
        })
      ).toThrow(/invalid service api degraded threshold/i)
    }
  })

  it('validates service intervalMinutes and http check redirect mode', () => {
    const parsed = parseStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          intervalMinutes: 5,
          checks: [{ type: 'http', url: 'https://a.dev', redirect: 'manual' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parsed.services[0]?.intervalMinutes).toBe(5)
    expect(parsed.services[0]?.checks[0]).toMatchObject({ type: 'http', redirect: 'manual' })

    for (const intervalMinutes of [0, -1, 1.5]) {
      expect(() =>
        parseStatusConfig({
          site: { name: 'Acme Status' },
          services: [
            {
              id: 'api',
              name: 'API',
              intervalMinutes,
              checks: [{ type: 'http', url: 'https://a.dev' }],
            },
          ],
          notifications: { providers: [] },
          maintenances: [],
        })
      ).toThrow(/invalid service api interval minutes/i)
    }

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'api',
            name: 'API',
            checks: [{ type: 'http', url: 'https://a.dev', redirect: 'error' }],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid service api check 0 redirect/i)
  })

  it('validates http expect headers and json assertions', () => {
    const parsed = parseStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          checks: [
            {
              type: 'http',
              url: 'https://a.dev/health',
              expect: {
                headers: { 'content-type': 'application/json' },
                json: { status: 'ok', version: 2, healthy: true, error: null },
              },
            },
          ],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parsed.services[0]?.checks[0]).toMatchObject({
      type: 'http',
      expect: {
        headers: { 'content-type': 'application/json' },
        json: { status: 'ok', version: 2, healthy: true, error: null },
      },
    })

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'api',
            name: 'API',
            checks: [
              {
                type: 'http',
                url: 'https://a.dev/health',
                expect: { json: { nested: { bad: true } } },
              },
            ],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid service api check 0 expect json nested/i)
  })

  it('validates dns checks and site brand accentColor and theme', () => {
    const parsed = parseStatusConfig({
      site: {
        name: 'Acme Status',
        brand: { accentColor: '#2563eb', theme: 'dark' },
      },
      services: [
        {
          id: 'dns-root',
          name: 'DNS',
          checks: [
            {
              type: 'dns',
              hostname: 'example.com',
              recordType: 'A',
              expectIncludes: ['93.184.216.34'],
            },
          ],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })

    expect(parsed.site.brand).toMatchObject({ accentColor: '#2563eb', theme: 'dark' })
    expect(parsed.services[0]?.checks[0]).toMatchObject({
      type: 'dns',
      hostname: 'example.com',
      recordType: 'A',
    })

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status', brand: { accentColor: 'blue' } },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid site brand accentColor/i)

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status', brand: { theme: 'solarized' } },
        services: [{ id: 'api', name: 'API', checks: [{ type: 'http', url: 'https://a.dev' }] }],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid site brand theme/i)

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'dns-bad',
            name: 'DNS',
            checks: [{ type: 'dns', hostname: 'example.com', recordType: 'SRV' }],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/invalid service dns-bad check 0 recordType/i)
  })

  it('validates secretHeaders on HTTP checks', () => {
    const valid = parseStatusConfig({
      site: { name: 'Acme Status' },
      services: [
        {
          id: 'api',
          name: 'API',
          checks: [
            {
              type: 'http',
              url: 'https://api.example.com/health',
              secretHeaders: {
                authorization: { secretName: 'API_TOKEN', prefix: 'Bearer ' },
                'x-api-key': { secretName: 'API_KEY' },
              },
            },
          ],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })
    expect(valid.services[0]?.checks[0]).toMatchObject({
      secretHeaders: {
        authorization: { secretName: 'API_TOKEN', prefix: 'Bearer ' },
        'x-api-key': { secretName: 'API_KEY' },
      },
    })

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'api',
            name: 'API',
            checks: [
              {
                type: 'http',
                url: 'https://api.example.com/health',
                secretHeaders: {
                  authorization: { secretName: '' },
                },
              },
            ],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/secretName/i)

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'api',
            name: 'API',
            checks: [
              {
                type: 'http',
                url: 'https://api.example.com/health',
                secretHeaders: {
                  authorization: { secretName: 'API_TOKEN', prefix: 123 },
                },
              },
            ],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/prefix/i)
  })

  it('validates heartbeat checks and exposeIncidentReason flags', () => {
    const valid = parseStatusConfig({
      site: { name: 'Acme Status' },
      exposeIncidentReason: true,
      services: [
        {
          id: 'backup',
          name: 'Backup',
          exposeIncidentReason: false,
          checks: [{ type: 'heartbeat', maxAgeMinutes: 60, secretName: 'BACKUP_TOKEN' }],
        },
      ],
      notifications: { providers: [] },
      maintenances: [],
    })
    expect(valid.exposeIncidentReason).toBe(true)
    expect(valid.services[0]?.exposeIncidentReason).toBe(false)

    expect(() =>
      parseStatusConfig({
        site: { name: 'Acme Status' },
        services: [
          {
            id: 'backup',
            name: 'Backup',
            checks: [{ type: 'heartbeat', maxAgeMinutes: 0 }],
          },
        ],
        notifications: { providers: [] },
        maintenances: [],
      })
    ).toThrow(/maxAgeMinutes/i)
  })
})
