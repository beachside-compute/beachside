# Beachside roadmap

Planned work only. Shipped features are in the package changelogs and [the docs](https://beachside.run/docs/). Live test results are on the [provider support page](apps/docs/src/content/docs/docs/providers/support.md).

## Providers

- **Agent37 adapter** (#319): replaces Runloop. A separately installed REST adapter for Agent37 Cloud's Sandbox API v1, experimental until it passes a live run.
- **Live tests for experimental adapters:** Vercel Sandbox, Boat, exe.dev and Modal have no completed live run. Re-check each native SDK before running; paid runs need a bounded plan and approval.
- **Candidates, not scheduled:** Tensorlake (#45), Cloudflare Sandboxes (#44), Prime Intellect (#43) and Isorun (#46). A new adapter must cover everything its provider supports when it lands.

## SDK and CLI

- **Broker grants from Beachside Cloud in the SDK:** with only `BEACHSIDE_TOKEN` set, `grant:` uses the org's hosted broker, as the CLI already does. Plan in the cloud repo's `docs/sdk-cloud.md`.
- **Protected previews on boxd and Freestyle:** `preview.access: "protected"` is refused there today. Options: a token-checking proxy in the sandbox, an ngrok tunnel, or tailnet-only serving that reuses the add-on Tailscale setup.
- **Rex and herdr follow-ups:** `attach` with keep-alive, `renew`, one Tailscale key per sandbox from an OAuth client, hooks that bring servers back after resume and clear tailnet and pairing state before a snapshot, and a `beachside ssh` command.
- **Orca** (#165): `--with orca`, per-workspace `beachside orca create|suspend|resume|destroy`, and an Orca plugin.
- **Restore mounts:** remove the deprecated empty-object restore-mount alias once its compatibility window ends.

## E2B qualification

- **Network isolation:** at `431cdaa`, blocked compute still reached `1.1.1.1:443` directly. Find the cause before rerunning, and don't claim isolation until then.
- **Old volume records:** keep the unresolved creator receipts until native evidence resolves them.
- **Unrun scenarios:** finite exec stdin, configured creation and private-default ingress denial.
