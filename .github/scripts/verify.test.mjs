import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { formatSummaryMarkdown, getChecks, runVerify } from './verify.mjs'

describe('verify runner', () => {
  it('returns all expected checks including integration by default', () => {
    const names = getChecks({ includeIntegration: true }).map((check) => check.name)

    assert.deepEqual(names, [
      'check:config',
      'lint',
      'typecheck',
      'build:web',
      'test:schema',
      'test:web',
      'test:worker',
      'test:scripts',
      'test:integration',
    ])
  })

  it('omits test:integration when includeIntegration is false', () => {
    const names = getChecks({ includeIntegration: false }).map((check) => check.name)

    assert.ok(names.includes('check:config'))
    assert.ok(names.includes('lint'))
    assert.ok(names.includes('typecheck'))
    assert.ok(names.includes('build:web'))
    assert.ok(names.includes('test:schema'))
    assert.ok(names.includes('test:web'))
    assert.ok(names.includes('test:worker'))
    assert.ok(names.includes('test:scripts'))
    assert.equal(names.includes('test:integration'), false)
  })

  it('formats markdown summary with passing, over-budget, and failed statuses', () => {
    const markdown = formatSummaryMarkdown(
      [
        { name: 'check:config', ok: true, durationMs: 200, budgetMs: 5_000 },
        { name: 'typecheck', ok: true, durationMs: 16_500, budgetMs: 15_000 },
        { name: 'test:worker', ok: false, durationMs: 3_200, budgetMs: 20_000 },
      ],
      16_500
    )

    assert.match(markdown, /\| `check:config` \| PASS \| 0\.20s \| 5\.00s \|/)
    assert.match(markdown, /\| `typecheck` \| PASS \(over budget\) \| 16\.50s \| 15\.00s \|/)
    assert.match(markdown, /\| `test:worker` \| FAIL \| 3\.20s \| 20\.00s \|/)
    assert.match(markdown, /Total wall-clock time: \*\*16\.50s\*\*/)
  })

  it('runs checks in parallel, reports failures, and writes step summary', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pulseflare-verify-'))
    const summaryPath = join(tempDir, 'summary.md')
    const stdoutChunks = []
    const stderrChunks = []
    const started = []

    const runner = async (check) => {
      started.push(check.name)
      const isFailure = check.name === 'test:web'
      return {
        name: check.name,
        budgetMs: check.budgetMs,
        ok: !isFailure,
        exitCode: isFailure ? 1 : 0,
        durationMs: 120,
        stdout: isFailure ? 'web test stdout' : '',
        stderr: isFailure ? 'web test stderr' : '',
      }
    }

    try {
      const result = await runVerify({
        includeIntegration: false,
        runner,
        summaryPath,
        stdout: { write: (chunk) => stdoutChunks.push(chunk) },
        stderr: { write: (chunk) => stderrChunks.push(chunk) },
      })

      assert.equal(result.ok, false)
      assert.equal(started.length, 8)
      assert.match(stderrChunks.join(''), /FAILED: test:web/)
      assert.match(stderrChunks.join(''), /web test stderr/)
      assert.match(stdoutChunks.join(''), /Total wall-clock time:/)

      const summary = readFileSync(summaryPath, 'utf8')
      assert.match(summary, /### Verification Summary/)
      assert.match(summary, /\| `test:web` \| FAIL \|/)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
