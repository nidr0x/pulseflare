import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseStatusConfig } from '@pulseflare/schema'

export function inspectStatusConfig(rawConfig, env = process.env) {
  const config = parseStatusConfig(rawConfig)
  const probes = { local: 0, region: 0, proxy: 0 }
  const secretNames = new Set()
  const warnings = []
  const staleAfterMinutes = config.staleAfterMinutes ?? 5
  let totalChecks = 0

  for (const service of config.services) {
    totalChecks += service.checks.length
    if (service.intervalMinutes !== undefined && service.intervalMinutes >= staleAfterMinutes) {
      warnings.push(
        `Service "${service.id}" has intervalMinutes=${service.intervalMinutes} >= staleAfterMinutes=${staleAfterMinutes}; it may appear stale between checks.`
      )
    }
    for (const check of service.checks) {
      const kind = check.probe?.kind ?? 'local'
      probes[kind] += 1
    }
  }

  const totalProviders = config.notifications.providers.length
  if (totalChecks + totalProviders > 40) {
    warnings.push(
      `Configured ${totalChecks} checks and ${totalProviders} notification providers (${totalChecks + totalProviders} potential subrequests), approaching the Cloudflare Workers Free limit of 50 subrequests per invocation.`
    )
  }

  for (const provider of config.notifications.providers) {
    if (provider.secretName) {
      secretNames.add(provider.secretName)
    }
  }

  const requiredSecrets = [...secretNames].sort()
  const requiresRemoteProbe = probes.region > 0
  const missingEnv = []

  if (requiresRemoteProbe) {
    if (!env.PULSEFLARE_REMOTE_PROBE_URL) {
      missingEnv.push('PULSEFLARE_REMOTE_PROBE_URL')
    }
    if (!env.PULSEFLARE_REMOTE_PROBE_TOKEN) {
      missingEnv.push('PULSEFLARE_REMOTE_PROBE_TOKEN')
    }
  }

  for (const secretName of requiredSecrets) {
    if (!env[secretName]) {
      missingEnv.push(secretName)
    }
  }

  return {
    siteName: config.site.name,
    servicesCount: config.services.length,
    maintenancesCount: config.maintenances.length,
    totalChecks,
    totalProviders,
    probes,
    requiredSecrets,
    requiresRemoteProbe,
    missingEnv,
    warnings,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const checkEnv = args.includes('--check-env')
  const configFlagIndex = args.indexOf('--config')
  const configPath =
    configFlagIndex >= 0 && args[configFlagIndex + 1]
      ? args[configFlagIndex + 1]
      : 'config/pulse.config.ts'

  const resolvedPath = resolve(process.cwd(), configPath)
  const loaded = await import(pathToFileURL(resolvedPath).href)
  const summary = inspectStatusConfig(loaded.default ?? loaded, process.env)

  console.log(
    `Config valid: ${summary.siteName} (${summary.servicesCount} services, ${summary.maintenancesCount} maintenances)`
  )
  console.log(
    `Probes: local=${summary.probes.local}, region=${summary.probes.region}, proxy=${summary.probes.proxy}`
  )
  console.log(
    `Notification secrets: ${summary.requiredSecrets.length > 0 ? summary.requiredSecrets.join(', ') : 'none'}`
  )

  for (const warning of summary.warnings) {
    console.warn(`Warning: ${warning}`)
  }

  if (checkEnv && summary.missingEnv.length > 0) {
    console.error(`Missing environment variables/secrets: ${summary.missingEnv.join(', ')}`)
    process.exitCode = 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
