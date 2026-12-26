# Pulseflare Remote Probe Example

Minimal Cloudflare Worker implementing the `region` and `proxy` probe protocol used by Pulseflare.

## Deploy

```bash
cd examples/remote-probe
npx wrangler secret put REMOTE_PROBE_TOKEN
npx wrangler deploy
```

Then configure `PULSEFLARE_REMOTE_PROBE_URL` and `PULSEFLARE_REMOTE_PROBE_TOKEN` in your main Pulseflare Worker, or set `probe: { kind: 'proxy', target: 'https://<your-probe>.workers.dev' }` on individual checks.
