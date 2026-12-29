# Deployment

Pulseflare supports Cloudflare Workers Builds and GitHub Actions. Workers Builds is the recommended path for a new installation; GitHub Actions remains available when you want deployment controlled from a repository workflow.

## Deploy with Cloudflare

Use the [Deploy to Cloudflare button](https://deploy.workers.cloudflare.com/?url=https://github.com/nidr0x/pulseflare) in the README. Cloudflare creates a repository in your GitHub or GitLab account, provisions D1, and configures Workers Builds.

Before adding personal service URLs or other private settings, make sure the generated repository is private. Edit `config/pulse.config.ts` in that repository. Each push to the production branch builds the site, applies pending D1 migrations, and deploys the Worker.

The `npm run deploy` command uses the root `wrangler.toml` for a standard installation. In the private deployment branch, it uses `apps/worker/wrangler.deploy.toml`, which the private repository workflow generates from its private configuration.

## Connect an existing Worker

The Deploy button creates a new Worker. To reuse an existing Worker and D1 database without forking the application source, keep a small private config repository with:

- `config/pulse.config.ts` — your private services, notifications, and maintenances.
- `.pulseflare-version` — the upstream tag, branch, or commit SHA to build (for example, `v0.4.0`).
- `.github/workflows/deploy.yml` — a thin caller workflow referencing `nidr0x/pulseflare/.github/workflows/publish-instance.yml@<ref>`.

Then connect the Worker in Cloudflare:

1. Open the Worker in Cloudflare and go to **Settings → Builds → Connect**.
2. Select your private config repository and set `cloudflare-deploy` as its production branch.
3. Set the root directory to `/`, the build command to `npm run build`, and the deploy command to `npm run deploy`.
4. Keep GitHub Actions deployment disabled for this Worker so only Workers Builds deploys it.

The reusable workflow checks out the pinned upstream release, overlays `config/pulse.config.ts`, runs `npm run verify`, renders `apps/worker/wrangler.deploy.toml` (including optional `route_pattern`, `route_zone_name`, and `disable_workers_dev` inputs), and publishes the orphan `cloudflare-deploy` branch. Keep the config repository private because both the config and the generated deploy branch contain your instance settings.

Cloudflare requires the Worker name to match the `name` in the Wrangler configuration, passed via the `worker_name` input.

## Deploy with GitHub Actions

This optional path deploys from the repository workflow. It does not require Wrangler on your machine.

## One-time setup

1. Create a repository from this template.
2. Create a Cloudflare API token.
3. Add the Cloudflare values to GitHub secrets.
4. Add the GitHub variable that enables deployment.
5. Push to `main` or `master`.

Run `npm run check:config` locally before deploying to validate `config/pulse.config.ts` and list any required probe or notification secrets.

The workflow finds or creates the D1 database, writes a temporary Wrangler config, applies the migrations, and deploys the Worker with static assets.

## Create a Cloudflare API token

In Cloudflare, open `My profile` > `API Tokens` > `Create Token` > `Custom token`.

Choose the narrowest permissions that work for your account:

- `Account` > `Cloudflare Workers Scripts` > `Edit`
- `Account` > `D1` > `Edit`

Scope the token to the account that will own the Worker and D1 database. If Cloudflare renames these permissions, choose the equivalent permissions for editing Workers and D1 in one account.

## Find your account ID

The workflow also needs `CLOUDFLARE_ACCOUNT_ID`.

To find it:

1. Open the Cloudflare dashboard.
2. Select the account you want to deploy into.
3. Open any Workers, D1, or domain page inside that account.
4. Copy `Account ID` from the right sidebar.

If the sidebar is not visible, open the Workers overview for the account. The account ID also appears in many dashboard URLs after `/accounts/`.

## Add GitHub secrets

In GitHub, open `Settings` > `Secrets and variables` > `Actions` > `Secrets`.

Add:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `PULSEFLARE_BOOTSTRAP_TOKEN` if you want to run the protected bootstrap endpoint after deployment
- `PULSEFLARE_REMOTE_PROBE_TOKEN` if you use regional probes

## Enable deployment

Deployment is off by default, which prevents forks and development repositories from deploying by accident.

In GitHub, open `Settings` > `Secrets and variables` > `Actions` > `Variables`.

Add:

- `PULSEFLARE_ENABLE_DEPLOY` = `true`

Optional variables:

- `PULSEFLARE_WORKER_NAME` defaults to `pulseflare-status`
- `PULSEFLARE_D1_NAME` defaults to `pulseflare-d1`
- `PULSEFLARE_CHECK_CRON` defaults to `* * * * *`
- `PULSEFLARE_REMOTE_PROBE_URL` is optional and enables shared remote execution for checks using `probe.kind = 'region'`
- `PULSEFLARE_HEALTHCHECK_URL` is required when deployment is enabled and must be the HTTPS base URL of the public Worker

Leave `PULSEFLARE_ENABLE_DEPLOY` unset in repositories that should only test and build.

## First deploy

Push to `main` or run the `Deploy Pulseflare` workflow manually.

The first deployment will:

- install dependencies (using cache restored on PRs and populated on `main`/`master`)
- run `npm run verify` in parallel (`check:config`, `typecheck`, web build, unit/script tests, and D1 integration tests) in the `verify` job
- upload `apps/web/dist` as the `pulseflare-web-dist` artifact from `verify` and download it in the `deploy` job
- find or create the configured D1 database
- apply migrations from `apps/worker/migrations`
- deploy the Worker from `apps/worker`
- serve the web UI from `apps/web/dist` as Worker static assets
- verify `/api/health`, `/api/public/snapshot`, and `/api/public/incidents` on the deployed Worker

Public API responses are served through the Worker edge cache for up to
30 seconds. `wrangler deploy` does not purge the Worker cache, so for up to
half a minute after a deploy some visitors may receive the previous
deployment's cached responses. The smoke check compares `snapshot` and
`incidents` service lists, so a genuinely inconsistent deployment still fails;
briefly stale-but-valid responses are accepted. Cache deletes are
same-datacenter only, so other regions also rely on this short TTL window.

If `PULSEFLARE_BOOTSTRAP_TOKEN` is set, the workflow stores it as a Worker
secret after deployment. A successful bootstrap request purges the cached
public routes, so the first visitors after setup do not see the empty
pre-install snapshot. Use a `POST` request with an authorization header to
bootstrap:

```bash
curl -X POST \
  -H "Authorization: Bearer $PULSEFLARE_BOOTSTRAP_TOKEN" \
  https://status.example.com/api/install/bootstrap
```

Webhook secrets referenced by `secretName` must also be added as Worker
secrets. Keep those values out of `pulse.config.ts` and Git history.

## Troubleshooting

If `Resolve Cloudflare resources` reports a missing token, check that both GitHub secrets exist and are available to Actions.

If deployment is skipped, check that `PULSEFLARE_ENABLE_DEPLOY` is a repository variable, not a secret, and that its value is exactly `true`.

If a D1 migration fails, check that the API token can edit D1 in the target account before rerunning the workflow.

If static assets do not update, check that the `Upload web assets` step in `verify` and `Download web assets` step in `deploy` transferred `apps/web/dist` before deployment.

If a regional probe always reports that no shared endpoint is configured, check that `PULSEFLARE_REMOTE_PROBE_URL` is set as a repository variable and points to an HTTPS probe service. Add the matching `PULSEFLARE_REMOTE_PROBE_TOKEN` secret; the workflow installs it as a Worker secret.

If the live deployment check fails, check that `PULSEFLARE_HEALTHCHECK_URL` points to the deployed public URL and that the scheduler has completed a run. The check retries while the health endpoint is still warming up.
