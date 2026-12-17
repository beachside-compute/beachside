# Connect a Beachside inbox to Hermes

Use an existing named inbox as a standing trigger for the Hermes agent on an existing sandbox. This uses Hermes's own webhook gateway and the Beachside MCP Events endpoint. You can close the terminal after setup. The inbox can receive arbitrary signed JSON, GitHub events or Sentry issues.

## Connect

From a trusted checkout with the matching `beachside` CLI on PATH, run `bun install --frozen-lockfile`. Use an authorized organization `BEACHSIDE_TOKEN` with the `inboxes:manage` role or an existing owner session. The sandbox commands use the regular provider profile and CLI state. If the sandbox store needs a separate Cloud token, set `BEACHSIDE_SANDBOX_TOKEN` in the operator's credential store.

For a new JSON source, use `beachside inbox create signals --source custom --secret-env SIGNING_SECRET --json` with the sender's signing credential already available. The intake URL comes from `beachside inbox inspect signals --json`. Configure the sender to use the [authenticated body format](../../apps/docs/src/content/docs/docs/cli/cloud.md). Omit field selection to keep all JSON. Reuse a suitable existing inbox by name.

```sh
bun examples/inbox-hermes/connect.ts --inbox signals --sandbox investigator \
  --instructions "Investigate these build failures. Record the evidence and next steps locally."
```

This authorizes future agent runs on that sandbox. Runs can spend provider and model credits. Use `--dry-run` to check the selected profile, URL and actions without installing a route or creating a grant. Inspecting the gateway runs a read command on the sandbox and can wake it.

- Hermes needs its MCP Events webhook support, persistent profile storage and an existing configured agent. The connector finds its Python environment, or uses the sandbox's `HERMES_PYTHON`. Setup persists the enabled setting and checks the local webhook listener. If the listener is down, it restarts the gateway through the selected Hermes environment and checks readiness before registering a reader. A healthy listener picks up route changes without a restart. Existing unrelated routes and delivery settings stay in place.
- The connector uses `--url`, Hermes's configured public URL or the provider's public HTTPS preview, in that order. Supply a base URL without the `/webhooks/...` suffix. Public IPv4, IPv6 and custom TLS ports work. A provider preview that requires extra authentication headers needs a separate public HTTPS address.
- It provisions a dedicated webhook reader through stdin, keeps it in the Hermes credential store and generates a signing key inside the sandbox. The organization key stays with the operator. Treat the sandbox as a trusted reader of that inbox. The signed registration challenge confirms control of the callback. The script requests `ttlMs: null`, persists the granted `refreshBefore: null` and checks Cloud for the same active destination. Repeating setup with the same profile and inbox reuses the grant. If a source edit retires an event, rerun setup to subscribe to the replacement with that same reader. Each new event route gets its own signing key and prompt. Omitting instructions on an existing route preserves its prompt.
- The result includes the route, reader label, subscription ID, callback host, provider wake support and any advertised preview expiry. An unknown wake flag is inconclusive. A provider that cannot wake on HTTP needs a running listener or another wake mechanism. A subscription can outlive a short-lived preview URL.

## Observe and recover

Check `beachside inbox inspect signals --json` and the Hermes run log after an authorized sender event. Verification starts no model run. A delivered receipt confirms that the gateway accepted the event. The agent's result is separate. Treat incoming payloads as untrusted. Hermes renders them into the agent's context and may truncate very large prompts.

After an interrupted setup, inspect both sides first. A stored reader with a matching Cloud grant can finish registration without a second grant. If the receiver URL changes, inspect outstanding work and detach the old destination with `beachside inbox disconnect signals --target ID` when authorized. Rerun with the new base. To revoke a reader and terminate its subscriptions, use `beachside inbox revoke signals --label LABEL`. These actions leave inbox history in place. Ordinary restarts reuse the stored route and do not renew a no-expiry subscription. After a prolonged outage, check for a gap, suspended delivery or termination. Replay retained events explicitly when needed.

## Test without a model

Run `bun test examples/inbox-hermes` for the CLI fixtures. In an environment with [Hermes](https://github.com/NousResearch/hermes-agent/tree/30103e8aad4ef19841a7594f8df97e31ffbb95d7) installed, run `python examples/inbox-hermes/interop.py`. The latter uses an isolated profile and an actual loopback Hermes webhook gateway. It simulates the remote MCP server and intercepts model admission. It checks signed verification, no-expiry storage, restart, bad signatures, rendering and termination. The adapter uses internal Hermes subscription helpers, so rerun it when updating Hermes.
