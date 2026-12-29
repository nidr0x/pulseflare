import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function assertSingleLineValue(value, label) {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
    throw new Error(`${label} must be a non-empty single-line string`)
  }

  return value
}

function replaceSingle(source, pattern, replacement, label) {
  if (!pattern.test(source)) {
    throw new Error(`Could not find ${label} in Wrangler config`)
  }

  return source.replace(pattern, replacement)
}

function addRemoteProbeUrl(config, remoteProbeUrl) {
  if (!remoteProbeUrl) {
    return config
  }

  try {
    if (new URL(remoteProbeUrl).protocol !== 'https:') {
      throw new Error()
    }
  } catch {
    throw new Error('remoteProbeUrl must be a valid HTTPS URL')
  }

  const variable = `PULSEFLARE_REMOTE_PROBE_URL = ${JSON.stringify(remoteProbeUrl)}`
  const lines = config.trimEnd().split(/\r?\n/)
  const varsIndex = lines.findIndex((line) => line.trim() === '[vars]')

  if (varsIndex >= 0) {
    const nextTableIndex = lines.findIndex((line, index) => index > varsIndex && line.startsWith('['))
    lines.splice(nextTableIndex >= 0 ? nextTableIndex : lines.length, 0, variable)
    return `${lines.join('\n')}\n`
  }

  const firstTableIndex = lines.findIndex((line) => line.startsWith('['))
  const varsBlock = ['[vars]', variable, '']
  lines.splice(firstTableIndex >= 0 ? firstTableIndex : lines.length, 0, ...varsBlock)
  return `${lines.join('\n')}\n`
}

function applyDisableWorkersDev(config, disableWorkersDev) {
  if (!disableWorkersDev) {
    return config
  }

  let next = config
  if (/^workers_dev = .*$/m.test(next)) {
    next = next.replace(/^workers_dev = .*$/m, 'workers_dev = false')
  } else {
    next = replaceSingle(next, /^(name = ".*")$/m, '$1\nworkers_dev = false', 'worker name')
  }

  if (/^preview_urls = .*$/m.test(next)) {
    next = next.replace(/^preview_urls = .*$/m, 'preview_urls = false')
  } else {
    next = replaceSingle(next, /^(workers_dev = false)$/m, '$1\npreview_urls = false', 'workers_dev')
  }

  return next
}

function addRoute(config, routePattern, routeZoneName) {
  const hasPattern = Boolean(routePattern)
  const hasZoneName = Boolean(routeZoneName)

  if (!hasPattern && !hasZoneName) {
    return config
  }

  if (!hasPattern || !hasZoneName) {
    throw new Error('routePattern and routeZoneName must both be provided together')
  }

  assertSingleLineValue(routePattern, 'routePattern')
  assertSingleLineValue(routeZoneName, 'routeZoneName')

  const routeBlock = [
    '[[routes]]',
    `pattern = ${JSON.stringify(routePattern)}`,
    `zone_name = ${JSON.stringify(routeZoneName)}`,
  ]
  const lines = config.trimEnd().split(/\r?\n/)
  const d1Index = lines.findIndex((line) => line.trim() === '[[d1_databases]]')

  if (d1Index >= 0) {
    lines.splice(d1Index, 0, ...routeBlock, '')
    return `${lines.join('\n')}\n`
  }

  lines.push('', ...routeBlock)
  return `${lines.join('\n')}\n`
}

export function renderDeployWranglerConfig({
  sourcePath = 'apps/worker/wrangler.toml',
  outputPath = 'apps/worker/wrangler.deploy.toml',
  workerName,
  databaseName,
  databaseId,
  checkCron = '* * * * *',
  remoteProbeUrl,
  routePattern,
  routeZoneName,
  disableWorkersDev = false,
} = {}) {
  if (!workerName || !databaseName || !databaseId) {
    throw new Error('workerName, databaseName, and databaseId are required')
  }

  assertSingleLineValue(workerName, 'workerName')
  assertSingleLineValue(databaseName, 'databaseName')
  assertSingleLineValue(databaseId, 'databaseId')
  assertSingleLineValue(checkCron, 'checkCron')

  let config = readFileSync(sourcePath, 'utf8')

  config = replaceSingle(config, /^name = ".*"$/m, `name = ${JSON.stringify(workerName)}`, 'worker name')
  config = applyDisableWorkersDev(config, disableWorkersDev)
  config = replaceSingle(config, /^database_name = ".*"$/m, `database_name = ${JSON.stringify(databaseName)}`, 'D1 database name')
  config = replaceSingle(config, /^database_id = ".*"$/m, `database_id = ${JSON.stringify(databaseId)}`, 'D1 database id')
  config = replaceSingle(config, /^crons = \[".*"\]$/m, `crons = [${JSON.stringify(checkCron)}]`, 'cron trigger')
  config = addRemoteProbeUrl(config, remoteProbeUrl)
  config = addRoute(config, routePattern, routeZoneName)

  writeFileSync(outputPath, config)

  return config
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  renderDeployWranglerConfig({
    workerName: process.env.PULSEFLARE_WORKER_NAME_RENDERED,
    databaseName: process.env.PULSEFLARE_D1_NAME_RENDERED,
    databaseId: process.env.PULSEFLARE_D1_ID_RENDERED,
    checkCron: process.env.PULSEFLARE_CHECK_CRON_RENDERED || '* * * * *',
    remoteProbeUrl: process.env.PULSEFLARE_REMOTE_PROBE_URL_RENDERED,
    routePattern: process.env.PULSEFLARE_ROUTE_PATTERN_RENDERED,
    routeZoneName: process.env.PULSEFLARE_ROUTE_ZONE_NAME_RENDERED,
    disableWorkersDev: process.env.PULSEFLARE_DISABLE_WORKERS_DEV_RENDERED === 'true',
  })
}
