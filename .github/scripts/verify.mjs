import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const UNIT_SCRIPT_TESTS = [
  '.github/scripts/resolve-cloudflare-resources.test.mjs',
  '.github/scripts/render-deploy-wrangler-config.test.mjs',
  '.github/scripts/deploy.test.mjs',
  '.github/scripts/deploy-workflow.test.mjs',
  '.github/scripts/smoke-test.test.mjs',
  '.github/scripts/check-config.test.mjs',
  '.github/scripts/verify.test.mjs',
]

export function getChecks({ includeIntegration = true } = {}) {
  const checks = [
    {
      name: 'check:config',
      command: 'node',
      args: ['.github/scripts/check-config.mjs'],
      budgetMs: 5_000,
    },
    {
      name: 'lint',
      command: 'npx',
      args: ['oxlint', 'apps', 'packages', 'config', '.github/scripts'],
      budgetMs: 10_000,
    },
    {
      name: 'typecheck',
      command: 'npx',
      args: ['tsc', '-b', 'tsconfig.json', '--pretty', 'false'],
      budgetMs: 15_000,
    },
    {
      name: 'build:web',
      command: 'npm',
      args: ['run', 'build', '--workspace', '@pulseflare/web'],
      budgetMs: 20_000,
    },
    {
      name: 'test:schema',
      command: 'npm',
      args: ['run', 'test', '--workspace', '@pulseflare/schema'],
      budgetMs: 10_000,
    },
    {
      name: 'test:web',
      command: 'npm',
      args: ['run', 'test', '--workspace', '@pulseflare/web'],
      budgetMs: 15_000,
    },
    {
      name: 'test:worker',
      command: 'npm',
      args: ['run', 'test', '--workspace', '@pulseflare/worker'],
      budgetMs: 20_000,
    },
    {
      name: 'test:scripts',
      command: 'node',
      args: ['--test', ...UNIT_SCRIPT_TESTS],
      budgetMs: 10_000,
    },
  ]

  if (includeIntegration) {
    checks.push({
      name: 'test:integration',
      command: 'node',
      args: ['--test', '.github/scripts/d1-migrations.test.mjs'],
      budgetMs: 30_000,
    })
  }

  return checks
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatSummaryMarkdown(results, totalMs) {
  const lines = [
    '### Verification Summary',
    '',
    '| Check | Status | Duration | Budget |',
    '| --- | --- | ---: | ---: |',
  ]

  for (const result of results) {
    const overBudget = result.durationMs > result.budgetMs
    const status = result.ok ? (overBudget ? 'PASS (over budget)' : 'PASS') : 'FAIL'
    lines.push(
      `| \`${result.name}\` | ${status} | ${formatSeconds(result.durationMs)} | ${formatSeconds(result.budgetMs)} |`
    )
  }

  lines.push('', `Total wall-clock time: **${formatSeconds(totalMs)}**`, '')
  return lines.join('\n')
}

function formatConsoleTable(results, totalMs) {
  const nameWidth = Math.max('Check'.length, ...results.map((r) => r.name.length))
  const lines = [
    '',
    `${'Check'.padEnd(nameWidth)}  Status  Duration  Budget`,
    `${'-'.repeat(nameWidth)}  ------  --------  ------`,
  ]

  for (const result of results) {
    const overBudget = result.durationMs > result.budgetMs
    const status = result.ok ? 'PASS  ' : 'FAIL  '
    const warning = overBudget ? '  [OVER BUDGET]' : ''
    lines.push(
      `${result.name.padEnd(nameWidth)}  ${status}  ${formatSeconds(result.durationMs).padStart(8)}  ${formatSeconds(result.budgetMs).padStart(6)}${warning}`
    )
  }

  lines.push('', `Total wall-clock time: ${formatSeconds(totalMs)}`)
  return lines.join('\n')
}

function defaultRunner(check) {
  return new Promise((resolve) => {
    const startedAt = performance.now()
    const stdoutChunks = []
    const stderrChunks = []

    const child = spawn(check.command, check.args, {
      env: process.env,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))

    child.on('error', (error) => {
      resolve({
        name: check.name,
        budgetMs: check.budgetMs,
        ok: false,
        exitCode: 1,
        durationMs: performance.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${error.message}`.trim(),
      })
    })

    child.on('close', (code) => {
      resolve({
        name: check.name,
        budgetMs: check.budgetMs,
        ok: code === 0,
        exitCode: code ?? 1,
        durationMs: performance.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

export async function runVerify({
  includeIntegration = true,
  runner = defaultRunner,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const checks = getChecks({ includeIntegration })
  const startedAt = performance.now()
  const results = await Promise.all(checks.map((check) => runner(check)))
  const totalMs = performance.now() - startedAt

  const failed = results.filter((result) => !result.ok)

  for (const result of failed) {
    stderr.write(`\n--- FAILED: ${result.name} (exit ${result.exitCode}) ---\n`)
    if (result.stdout.trim()) {
      stderr.write(`${result.stdout.trim()}\n`)
    }
    if (result.stderr.trim()) {
      stderr.write(`${result.stderr.trim()}\n`)
    }
  }

  stdout.write(`${formatConsoleTable(results, totalMs)}\n`)

  if (summaryPath) {
    appendFileSync(summaryPath, formatSummaryMarkdown(results, totalMs), 'utf8')
  }

  return { ok: failed.length === 0, results, totalMs }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const includeIntegration = !process.argv.includes('--unit-only')
  const { ok } = await runVerify({ includeIntegration })
  if (!ok) {
    process.exitCode = 1
  }
}
