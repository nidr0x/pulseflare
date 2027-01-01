import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const WORKFLOW_PATH = new URL('../workflows/deploy.yml', import.meta.url)

describe('deploy workflow', () => {
  it('allows enabled deploys from pushes and manual runs on main or master', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const deployJob = workflow.slice(workflow.indexOf('  deploy:'))
    const condition = deployJob.split('\n').find((line) => line.trimStart().startsWith('if:'))

    assert.match(condition, /github\.event_name == 'push'/)
    assert.match(condition, /github\.event_name == 'workflow_dispatch'/)
    assert.match(condition, /github\.ref == 'refs\/heads\/main'/)
    assert.match(condition, /github\.ref == 'refs\/heads\/master'/)
    assert.match(condition, /vars\.PULSEFLARE_ENABLE_DEPLOY == 'true'/)
  })

  it('runs unified verify command with blobless checkout and timeout', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const verifyJob = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  deploy:'))
    assert.match(verifyJob, /timeout-minutes:\s*\d+/)
    assert.match(verifyJob, /filter:\s*blob:none/)
    assert.match(verifyJob, /run:\s*npm run verify\b/)
  })

  it('restores cache on PRs and populates cache only outside PRs', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const verifyJob = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  deploy:'))

    assert.match(
      verifyJob,
      /if:\s*github\.event_name == 'pull_request'\s*\n\s*uses:\s*actions\/cache\/restore@v4/
    )
    assert.match(
      verifyJob,
      /if:\s*github\.event_name != 'pull_request'\s*\n\s*uses:\s*actions\/cache@v4/
    )
  })

  it('cancels stale pull request runs while queueing deploys sequentially', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const lines = workflow.split('\n')

    const concurrencyIndex = lines.findIndex((line) => line === 'concurrency:')

    assert.ok(concurrencyIndex >= 0, 'top-level concurrency: block is required')
    assert.ok(
      lines.slice(0, concurrencyIndex - 1).some((line) => line.startsWith('on:')),
      'concurrency should be a top-level setting next to on:'
    )

    const body = lines.slice(concurrencyIndex + 1, concurrencyIndex + 4)
    assert.equal(body[0], '  group: deploy-${{ github.ref }}')
    assert.equal(body[1], "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}")

    assert.ok(
      lines.every((line) => !line.includes('cancel-in-progress: true')),
      'deploys must queue sequentially instead of cancelling an in-flight deploy'
    )
  })

  it('builds web assets once in verify and promotes them to deploy', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const verifyJob = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  deploy:'))
    const lines = workflow.split('\n')
    const deployJobIndex = lines.findIndex((line) => line === '  deploy:')

    assert.ok(deployJobIndex >= 0, 'deploy job is required')
    assert.match(verifyJob, /uses:\s*actions\/upload-artifact@v4/)
    assert.match(verifyJob, /name:\s*pulseflare-web-dist/)
    assert.match(verifyJob, /path:\s*apps\/web\/dist/)

    const nextJobIndex = lines.findIndex(
      (line, index) => index > deployJobIndex && /^  [A-Za-z0-9_-]+:$/.test(line)
    )
    const deployJobLines = lines.slice(
      deployJobIndex + 1,
      nextJobIndex < 0 ? lines.length : nextJobIndex
    )
    const deployJobText = deployJobLines.join('\n')
    const downloadIndex = deployJobLines.findIndex(
      (line) => line.trim() === 'uses: actions/download-artifact@v4'
    )
    const workerDeployIndex = deployJobLines.findIndex(
      (line) => line.trim() === 'run: npx wrangler deploy --config apps/worker/wrangler.deploy.toml'
    )

    assert.match(deployJobText, /timeout-minutes:\s*\d+/)
    assert.match(deployJobText, /filter:\s*blob:none/)
    assert.match(deployJobText, /name:\s*pulseflare-web-dist/)
    assert.equal(
      deployJobText.includes('npm run build --workspace @pulseflare/web'),
      false,
      'deploy job must promote the built web artifact instead of rebuilding'
    )
    assert.ok(downloadIndex >= 0, 'deploy job must download web assets artifact')
    assert.ok(workerDeployIndex > downloadIndex, 'web assets must download before deploying the Worker')
  })

  it('rolls back the Worker when post-deploy verification fails', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const deployJob = workflow.slice(workflow.indexOf('  deploy:'))
    const verifyStepIndex = deployJob.indexOf('- name: Verify live deployment')
    const rollbackStepIndex = deployJob.indexOf('- name: Roll back Worker on failed verification')

    assert.match(deployJob, /id:\s*deploy_worker/)
    assert.ok(rollbackStepIndex > verifyStepIndex, 'rollback step must follow smoke test verification')
    const rollbackStep = deployJob.slice(rollbackStepIndex)
    assert.match(rollbackStep, /if:\s*failure\(\) && steps\.deploy_worker\.outcome == 'success'/)
    assert.match(
      rollbackStep,
      /run:\s*npx wrangler rollback --yes --config apps\/worker\/wrangler\.deploy\.toml/
    )
  })

  it('configures PULSEFLARE_MCP_TOKEN secret when provided', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8')
    const deployJob = workflow.slice(workflow.indexOf('  deploy:'))

    assert.match(deployJob, /PULSEFLARE_MCP_TOKEN:\s*\$\{\{\s*secrets\.PULSEFLARE_MCP_TOKEN\s*\}\}/)
    assert.match(deployJob, /wrangler secret put PULSEFLARE_MCP_TOKEN/)
  })
})

describe('publish-instance reusable workflow', () => {
  const PUBLISH_WORKFLOW_PATH = new URL('../workflows/publish-instance.yml', import.meta.url)

  it('exposes workflow_call and verifies instance config against upstream', () => {
    const workflow = readFileSync(PUBLISH_WORKFLOW_PATH, 'utf8')
    const verifyStart = workflow.indexOf('\n  verify:')
    const publishStart = workflow.indexOf('\n  publish:')
    const verifyJob = workflow.slice(verifyStart, publishStart)

    assert.match(workflow, /^on:\n  workflow_call:/m)
    assert.match(verifyJob, /timeout-minutes:\s*\d+/)
    assert.match(verifyJob, /filter:\s*blob:none/)
    assert.match(verifyJob, /run:\s*npm run verify\b/)
  })

  it('renders Wrangler config with route options and publishes orphan deploy branch', () => {
    const workflow = readFileSync(PUBLISH_WORKFLOW_PATH, 'utf8')
    const publishJob = workflow.slice(workflow.indexOf('  publish:'))

    assert.match(publishJob, /run:\s*node \.github\/scripts\/render-deploy-wrangler-config\.mjs/)
    assert.match(publishJob, /PULSEFLARE_ROUTE_PATTERN_RENDERED:/)
    assert.match(publishJob, /PULSEFLARE_ROUTE_ZONE_NAME_RENDERED:/)
    assert.match(publishJob, /PULSEFLARE_DISABLE_WORKERS_DEV_RENDERED:/)
    assert.match(publishJob, /rm -rf \.\.\/source\/\.github\/workflows/)
    assert.match(publishJob, /git switch --orphan "\$\{DEPLOY_BRANCH\}"/)
    assert.match(publishJob, /git push --force origin "HEAD:\$\{DEPLOY_BRANCH\}"/)
  })
})
