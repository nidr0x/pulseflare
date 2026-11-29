# UptimeFlare: next reliability improvements

Roadmap prepared with GPT-6.2 Sol and executed with GPT-6 Luna at maximum reasoning effort.

## Scope and constraints

- Preserve all existing changes in the working tree. Do not reset, check out, rebase, commit, push, or deploy.
- Keep GitHub Actions verification available for pull requests; permit deployment only from the repository's configured default branch and only when `PULSEFLARE_ENABLE_DEPLOY` is `true`.
- Separate target health from probe infrastructure health. Missing or invalid remote probe configuration and remote transport/protocol failures must not count as target outages.
- Preserve per-location history while making service uptime and incident transitions follow the configured `failurePolicy`.
- Do not reinterpret historical per-location rollups as service-level observations. New service-level history must have an explicit unknown/unavailable period before its data starts.
- Make maintenance notification behavior explicit and avoid sending a resolution event for an incident whose opening was suppressed unless the provider has already received that opening.
- Do not treat cached public responses as proof of the new deployment's configuration.

## Roadmap

### 1. [x] Deploy from the repository default branch

**Files:** `.github/workflows/deploy.yml`, `.github/scripts/deploy-workflow.test.mjs`, `docs/deployment.md`.

- Remove the hard-coded `main` assumption. Ensure pushes to the actual default branch can trigger deployment and manual dispatch from that branch can pass the deploy guard.
- Keep `verify` running on pull requests and keep deployment gated by `PULSEFLARE_ENABLE_DEPLOY`.
- Make the branch policy testable without embedding the present branch name in the application logic.

**Acceptance:** workflow triggers on the current `master` branch, deployment is skipped for other branches and pull requests, and the enable variable remains mandatory.

### 2. [x] Distinguish probe errors from service failures

**Files:** `apps/worker/src/domain/check-runner.ts`, `apps/worker/src/domain/scheduler.ts`, schema/types and tests as required, `docs/configuration.md`.

- Represent successful, failed-target, and no-evidence probe outcomes separately.
- Treat missing regional endpoint/token, remote non-2xx, timeout, and malformed probe payload as no evidence; they must not increment failure/recovery streaks or incident thresholds.
- Evaluate configured locations with a stable denominator. A location with multiple checks is healthy only when its checks satisfy the location policy; an unobserved location remains unknown.
- Give each proxy target a stable, non-sensitive location identity rather than grouping all proxies into one bucket.

**Acceptance:** remote infrastructure errors cannot open or resolve incidents; `all` and `majority` produce documented results for mixed healthy/down/unknown locations; separate proxy targets remain separate history rows.

### 3. [x] Align service uptime with failure policy

**Files:** new D1 migration, `apps/worker/src/install.ts`, `apps/worker/src/domain/scheduler.ts`, `apps/worker/src/repositories/d1.ts`, public payload and tests, `.github/scripts/d1-migrations.test.mjs`, `docs/architecture.md`.

- Persist one service-level observation per completed check run, alongside the existing per-location rollups.
- Derive service uptime and daily service history from those observations, so charts agree with the operational result and `failurePolicy`.
- Leave pre-migration service-level history unknown; do not infer it from weighted probe counts.
- Keep regional history and latency sourced from location rollups.
- Prune service-level rollups with the same retention cutoff as regional rollups.

**Acceptance:** majority/all examples produce matching live status, daily state, and uptime; upgrade and fresh bootstrap create the new schema; pre-migration days are shown as unavailable for the service-level metric.

### 4. [x] Make maintenance notifications stateful

**Files:** notification schema/migration if needed, `apps/worker/src/domain/scheduler.ts`, `apps/worker/src/domain/notification-engine.ts`, tests, `docs/configuration.md`.

- Track whether each provider's opening event was suppressed during maintenance or is pending/ambiguous/delivered.
- If an outage remains active when maintenance ends, enqueue the opening event once.
- If the incident resolves during maintenance and no opening was delivered, do not send a stray resolution event. Preserve resolution for providers that received the opening.
- Keep at-least-once delivery semantics and the stable delivery ID; document ambiguous timeout behavior.

**Acceptance:** tests cover outage begins during maintenance and persists beyond it, recovery within maintenance, an already-notified incident spanning maintenance, provider-specific delivery outcomes, and retry ambiguity.

### 5. [x] Verify the deployed scheduler revision and configured services

**Files:** scheduler-run migration and persistence, `apps/worker/src/routes/public.ts`, deployment config renderer and workflow, `.github/scripts/smoke-test.mjs` and tests, docs.

- Store the Worker commit SHA on each scheduler run and expose it in health data.
- Make the smoke check wait for a completed scheduler run from the expected SHA, separately from Worker readiness.
- Pass the expected service IDs from the checked-in config to the smoke test and compare the public payload to that exact set, not only to another potentially stale cached route.

**Acceptance:** old successful runs and stale public caches cannot satisfy deployment verification; a missing or extra configured service fails the smoke check.

### 6. [x] Keep per-service UI freshness consistent

**Files:** `apps/worker/src/routes/public.ts`, `apps/web/src/lib/api.ts`, `apps/web/src/components/ServiceGroupList.tsx`, tests, docs as appropriate.

- Include each service's check timestamp in its public record.
- Recalculate card freshness in the browser and mark stale or unavailable rows as unknown when the request fails or the timestamp expires.
- Preserve incident/history content and avoid implying a stale green or red live state.

**Acceptance:** after a fresh snapshot ages beyond the threshold or refresh fails, service badges agree with the hero's unknown/stale state and recover when fresh data arrives.

## Verification results

- `npm run test --workspace @pulseflare/worker` — passed: 13 files, 120 tests.
- `npm run test --workspace @pulseflare/web` — passed: 2 files, 32 tests.
- `node --test .github/scripts/resolve-cloudflare-resources.test.mjs .github/scripts/render-deploy-wrangler-config.test.mjs .github/scripts/deploy-workflow.test.mjs .github/scripts/smoke-test.test.mjs` — passed: 17 tests.
- `apps/worker/src/install.test.ts` verifies bootstrap schema parity against all migrations and upgrades pre-0008 state without inventing service history; passed in the Worker suite.
- `npm run build` — passed.
- `npm run lint` — passed.
- `git diff --check` — passed.
- `npm run test:integration` was attempted but Wrangler D1 local mode failed before migration execution with `listen EPERM: operation not permitted 127.0.0.1`. The equivalent complete-schema/bootstrap parity and upgrade coverage runs with Node's local SQLite database in `install.test.ts`; the Wrangler integration result remains an environment limitation.
- No GitHub Actions run or production deployment was performed.
