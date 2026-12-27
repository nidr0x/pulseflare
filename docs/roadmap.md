# Roadmap

Pulseflare stays small: config in code, status data in D1, and deployment through GitHub Actions.

## Completed

- Use one canonical public snapshot API instead of demo UI state.
- Calculate uptime and regional latency history from daily rollups, with retention cleanup.
- Use thresholded incident transitions and retryable webhook notifications.
- Support configurable regional failure policies and incident impact labels.
- Protect bootstrap with a POST request and an Authorization header.
- Add scheduler run leases and a health endpoint.
- Add remote region and proxy probe execution.
- Add native notification provider integrations (Discord, Slack, Telegram, ntfy) with minimum impact filtering.
- Add DNS checks via DoH and HTTP header / JSON field assertions.
- Add global SVG status badge (`/api/public/badge.svg`), `/api/health` diagnostics, and `POST /api/install/test-notification`.
- Add `site.brand.accentColor`, `site.brand.theme`, and footer links to the Atom feed and global badge.
- Add reference remote probe Worker in `examples/remote-probe/`.
- Expand service detail view (`/services/:id`) with per-service incidents and copyable badge snippets.

## Near term

- Filter `/incidents` by status and impact.

## Later

- Add more status-page branding options.
- Add incident RSS or Atom feeds. (Atom feed at `/api/public/feed.xml`)
- Add SVG status badges (`/api/public/badge/:serviceId.svg`) and latency-based degraded status.
- Expand external probe support beyond the current region and proxy routing.

## Non-goals for now

- A hosted SaaS control plane.
- A required admin UI.
- A required local CLI for normal installs.
- Terraform as the default path for new users.
