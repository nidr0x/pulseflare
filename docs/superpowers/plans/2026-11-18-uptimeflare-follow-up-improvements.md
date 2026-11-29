# UptimeFlare: follow-up improvements

Roadmap prepared with GPT-6.2 Sol. Implementation began with GPT-6 Luna at maximum reasoning effort; after its second run stalled, GPT-6.2 Sol completed and verified the remaining work.

## Scope and constraints

- Preserve all existing local changes.
- The starting checkout was one commit behind `origin/tdd-improvements`; build the follow-up branch from the upstream tip in isolation and leave the existing checkout untouched.
- Do not deploy this roadmap's changes.
- Keep the public API shape stable where possible. Add fields only when the UI needs them and can derive them safely.
- Use migrations for existing D1 databases and mirror required schema objects in `BOOTSTRAP_SCHEMA_SQL`.
- Measure history materialization cost before changing its storage or update strategy.

## Roadmap

### 1. [x] Keep confirmed outages visible with partial data

**Files:** `apps/worker/src/routes/public.ts`, `apps/web/src/components/HeroStatus.tsx`, focused public route and web tests.

- A fresh confirmed failure takes precedence over missing or stale checks when choosing the overall status.
- Show the number of services without a current result while preserving the existing summary response shape.

**Acceptance:** a confirmed down service remains visibly degraded when another service has no current result; all-unknown data remains unknown.

### 2. [x] Preserve active incidents in the public history

**Files:** `apps/worker/src/repositories/d1.ts`, `apps/web/src/routes/IncidentsPage.tsx`, migration and D1 tests.

- Return all open incidents for active services plus the 50 most recent resolved incidents.
- Keep the list deterministically ordered and label it as recent history.
- Add a query index in the migration if required by the chosen query and mirror it in bootstrap SQL.

**Acceptance:** an old open incident remains visible after more than 50 newer resolutions; removed services do not leave stale open incidents in the public view.

### 3. [x] Index scheduler health and incident-history queries

**Files:** new `apps/worker/migrations/0007_runtime_query_indexes.sql`, `apps/worker/src/install.ts`, `.github/scripts/d1-migrations.test.mjs`, `apps/worker/src/repositories/d1.test.ts`.

- Add an index matching the completed-run filter and `finished_at` ordering.
- Add a partial resolved-incident ordering index only if the final query uses it.
- Verify both fresh bootstrap and migration upgrade paths.

**Acceptance:** the health query and recent resolved query can use matching indexes, and both schema installation paths create them.

### 4. [x] Validate cached snapshots and public API responses

**Files:** `apps/worker/src/routes/public.ts`, `apps/web/src/lib/api.ts`, focused Worker and web tests.

- Reject materialized rows whose service records lack fields consumed by the public UI; fall back to live computation.
- Validate public response JSON before treating it as a snapshot or incident page; malformed payloads follow the existing error and retry path.

**Acceptance:** malformed stored or fetched payloads do not reach components that assume `history`, `locations`, and valid dates.

### 5. [x] Make webhook retries safe to deduplicate

**Files:** `apps/worker/src/domain/notification-engine.ts`, notification tests, `docs/configuration.md`.

- Send a stable `X-Pulseflare-Delivery-Id` from the outbox row ID without overwriting user-configured headers.
- Document that external delivery is at least once and may be retried after an ambiguous timeout.

**Acceptance:** every retry of one outbox entry carries the same delivery ID; configured headers retain their current behavior.

### 6. [x] Catch invalid configuration before deployment

**Files:** `packages/schema/src/config.ts`, `config/pulse.config.ts` validation entry point, `.github/workflows/deploy.yml`, `docs/configuration.md`, schema tests.

- Run `parseStatusConfig` on the checked-in config in `verify`, before the deploy job can migrate D1.
- Bound `timeoutMs` to a documented positive range that fits the check runner.

**Acceptance:** invalid config and out-of-range timeouts fail verification before Cloudflare resources are changed.

### 7. [x] Verify the deployed revision and static assets

**Files:** `.github/workflows/deploy.yml`, `.github/scripts/render-deploy-wrangler-config.mjs` and its tests, `.github/scripts/smoke-test.mjs` and its tests, `apps/worker/src/routes/public.ts`, `apps/worker/src/config.ts`, `docs/deployment.md`.

- Permit manual deploys only from `main` and only when deployment is enabled.
- Expose the deployed commit SHA through uncached health and assert the expected SHA in the smoke check.
- Fetch `/`, then verify the referenced same-origin JavaScript asset responds successfully with a JavaScript content type.
- Treat fresh health and fresh scheduler completion as separate signals; do not infer that the new cron ran from the SHA alone.

**Acceptance:** a prior deployment's health cannot satisfy a revision check, missing assets fail the smoke check, and manual dispatch follows the documented guard.

### 8. [x] Measure history materialization before optimizing it

**Files:** `apps/worker/src/repositories/d1.ts`, `apps/worker/src/routes/public.ts`, `apps/worker/src/domain/scheduler.ts`, focused scheduler checks, `docs/architecture.md`.

- Record the rollup query duration and D1 `rows_read` when the scheduler materializes a snapshot.
- Keep metric fields optional because test doubles or some runtimes may omit D1 metadata.
- Use observed reads to decide whether to incrementally update the open UTC day; do not redesign historical storage in this change.

**Acceptance:** successful materializations report duration and available row-read metadata without failing the scheduler when metadata is absent.

## Verification sequence

1. Run the focused schema, Worker route/repository, scheduler, notification, and web tests for the changed behavior.
2. Run migration coverage and workflow/smoke-script tests.
3. Run `npm run build`, `npm run lint`, and `git diff --check`.
4. Report local verification separately from CI and runtime. No production deployment is part of this roadmap.
