# Connect a Beachside inbox to Hermes

Use an existing named inbox as a standing trigger for the Hermes agent on an existing sandbox. This uses Hermes's own webhook gateway and the Beachside MCP Events endpoint. You can close the terminal after setup. The inbox can receive arbitrary signed JSON, GitHub events or Sentry issues.

## Connect

From a trusted checkout with the matching `beachside` CLI on PATH, run `bun install --frozen-lockfile`. Use an authorized organization `BEACHSIDE_TOKEN` with the `inboxes:manage` role or an existing owner session. The sandbox commands use the regular provider profile and CLI state. If the sandbox store needs a separate Cloud token, set `BEACHSIDE_SANDBOX_TOKEN` in the operator's credential store.

For a new JSON source, use `beachside inbox create signals --source custom --secret-env SIGNING_SECRET --json` with the sender's signing credential already available. Use `data.endpoint` from the create response or recover it later with `beachside inbox inspect signals --json`. Configure the sender to use the [authenticated body format](../../apps/docs/src/content/docs/docs/cli/cloud.md). Omit field selection to keep all JSON. Reuse a suitable existing inbox by name.

```sh
bun examples/inbox-hermes/connect.ts --inbox signals --sandbox investigator \
  --instructions "Investigate these build failures. Record the evidence and next steps locally."
```

This authorizes future agent runs on that sandbox. Runs can spend provider and model credits. Use `--dry-run` to check the selected profile, URL and actions without installing a route or creating a grant. Inspecting the gateway runs a read command on the sandbox and can wake it.

- Hermes needs its MCP Events webhook support, persistent profile storage and an existing configured agent. The connector finds its Python environment, or uses the sandbox's `HERMES_PYTHON`. Setup persists the enabled setting and checks the local webhook listener. If the listener is down, it restarts the gateway through the selected Hermes environment and checks readiness before registering a reader. A healthy listener picks up route changes without a restart. Existing unrelated routes and delivery settings stay in place.
- The connector uses `--url`, Hermes's configured public URL or the provider's public HTTPS preview, in that order. Supply a base URL without the `/webhooks/...` suffix. Public IPv4, IPv6 and custom TLS ports work. A provider preview that requires extra authentication headers needs a separate public HTTPS address.
- It provisions a dedicated webhook reader through stdin, keeps it in the Hermes credential store and generates a signing key inside the sandbox. The organization key stays with the operator. Treat the sandbox as a trusted reader of that inbox. The signed registration challenge confirms control of the callback. The script requests `ttlMs: null`, persists the granted `refreshBefore: null` and checks Cloud for the same active destination. Repeating setup with the same profile and inbox reuses the grant. If a source edit retires an event, rerun setup to subscribe to the replacement with that same reader. Each new event route gets its own signing key and prompt. Omitting instructions on an existing route preserves its prompt.
- The result includes the route, reader label, subscription ID, callback host, provider wake support and any advertised preview expiry. An unknown wake flag is inconclusive. A provider that cannot wake on HTTP needs a running listener or another wake mechanism. A subscription can outlive a short-lived preview URL.

## Investigate production Sentry issues

Use this path for a request like “Set up our existing Hermes agent to investigate production Sentry issues.” It includes the connection step. Supply the Sentry organization and project slugs, an existing dedicated internal integration slug, the new or existing inbox name and a sandbox with access to the code.

```sh
bun examples/inbox-hermes/sentry.ts --org example --project api --app api-alerts \
  --inbox production-errors --sandbox investigator
```

The operator can use an authorized secret store. No credentials go in the command.

| Credential | Where it is used |
| --- | --- |
| `BEACHSIDE_TOKEN` | The setup process manages the inbox with `inboxes:manage`. |
| `SENTRY_AUTH_TOKEN` | The setup process reads the [project](https://docs.sentry.io/api/projects/retrieve-a-project/), [integration](https://docs.sentry.io/api/integration/retrieve-a-custom-integration-by-id-or-slug/) and [installation](https://docs.sentry.io/api/integration/list-an-organizations-integration-platform-installations/). Use project read and organization read access. A change to webhook settings needs a [user-backed token](https://github.com/getsentry/sentry/blob/master/src/sentry/sentry_apps/api/endpoints/sentry_app_details.py#L135-L137) with `org:write` or `org:admin`. Delivery has no ongoing dependency on that token or user. |
| `SENTRY_CLIENT_SECRET` | The signing key of the selected integration. Needed for initial intake if the API masks the secret. It travels to Cloud through CLI stdin. It stays out of the sandbox. |
| `SENTRY_READ_TOKEN` | A separate organization integration credential with `event:read`. The installer provisions it in the Hermes credential store and checks project issue access from the sandbox. It can also use an existing reader there. Use a machine credential that survives employee offboarding. |

`SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_APP` and `SENTRY_HOST` supply defaults. Use `--host` for the Sentry region, for example `de.sentry.io`. The source URL and signing key belong to one internal integration. Choose a dedicated integration because [webhook settings](https://docs.sentry.io/api/integration/update-an-existing-custom-integration/) apply across the Sentry organization. Setup preserves an unrelated destination. Existing exact event selections are kept when adding `issue.created` and `issue.unresolved`.

If the request authorizes creating a new dedicated integration, replace `--app api-alerts` with `--create-app "Beachside production errors"`. It checks for an existing integration with that name before creating one with `event:read`. Sentry marks [this creation endpoint](https://github.com/getsentry/sentry/blob/master/src/sentry/sentry_apps/api/endpoints/sentry_apps.py) private and can change it. It does not issue a default read token. Setup uses the signing secret when Sentry returns it. If the response is interrupted, check which app and inbox exist before resuming. If it is already masked and creation did not finish, recovery needs the original signing credential. Setup never rotates it automatically.

`--dry-run` discovers the source and existing resources without provisioning them. If the integration or inbox does not exist, the preview stops before receiver setup. On a normal run the installer checks the source identity, sends an authenticated ignored action when it has the signing secret and verifies the Hermes route before updating Sentry. It reads the settings back. `signatureChecked` records whether the source key was tested. `liveIssueObserved: false` means the installer did not observe a real incident. To validate delivery, correlate an authorized issue occurrence with the inbox receipt, successful delivery attempt and Hermes run.

Cloud accepts only the matching project's new and regressed error issues for this source. The Hermes script reads the [issue occurrence](https://docs.sentry.io/api/events/retrieve-an-issue-event/) and checks the issue, project, occurrence time and environment. For regressions, Sentry's latest occurrence can move during a burst. If its timestamp differs from the webhook by more than one second the script reports `occurrence-changed`. This can skip investigation during a burst, but avoids attributing a newer event's environment to a different occurrence. A confirmed non-production event starts no agent run. If evidence is unavailable, ambiguous or already superseded, the prompt asks the agent to record that problem and stop. By default a confirmed production occurrence requests a local investigation, evidence and a proposed test. Supply `--instructions` or pipe a complete task with `--instructions-stdin` to change this assignment while keeping the production and untrusted-data checks. These are agent instructions. Use a sandbox with appropriate read access and tool permissions.

Run `python3 -B -m unittest discover -s examples/inbox-hermes` for the offline installer, route and filter tests. Bun runs them in CI and locally when Python 3 is available.

## Change the assignment from a new session

Hermes stores its instructions in the native webhook route. A later installer can rediscover that route with the inbox name, organization key and authorized sandbox profile. For example, after the user authorizes draft PRs, check which repository the sandbox can work on and whether it has scoped branch and draft-PR permissions. Use the actual repository in the instructions.

```sh
beachside inbox inspect production-errors --json
beachside inspect investigator --json
bun examples/inbox-hermes/connect.ts --inbox production-errors --sandbox investigator \
  --task-only --instructions-stdin <<'TASK'
Investigate each confirmed production issue in example/api. Record the evidence.
If you can reproduce the issue, add a failing regression test, make the smallest
fix and run the relevant checks. Only after they pass, open a draft PR in
example/api or update the existing draft for this issue. Check for duplicates.
If uncertain or missing access, report the blocker locally. Never merge,
deploy or resolve the Sentry issue. Keep customer data out of GitHub.
TASK
```

`--task-only` updates the prompt on an existing active connection. It uses the saved callback URL and requires no Sentry administration credentials. It leaves the script, signing key, reader, cursor and subscription in place. It neither restarts the gateway nor sends a challenge. The recipe checks for a concurrent change, reads back the saved route and confirms the subscription in Cloud. Repeating the same task returns the same `revision` fingerprint. The output omits the prompt and keys.

Supply the complete replacement task. A plain setup rerun without instructions keeps it. Hermes uses the updated prompt on new deliveries. Already admitted runs can still have the earlier instructions. A prompt grants no tool permissions. Give the agent only the repository access authorized for its assignment. An active subscription and a saved revision confirm configuration. Check the run log and GitHub separately for the actual result.

## Observe and recover

Check `beachside inbox inspect signals --json` and the Hermes run log after an authorized sender event. Verification starts no model run. A delivered receipt confirms that the gateway accepted the event. The agent's result is separate. Treat incoming payloads as untrusted. Hermes renders them into the agent's context and may truncate very large prompts.

After an interrupted setup, inspect both sides first. A stored reader with a matching Cloud grant can finish registration without a second grant. If the receiver URL changes, inspect outstanding work and detach the old destination with `beachside inbox disconnect signals --target ID` when authorized. Rerun with the new base. To revoke a reader and terminate its subscriptions, use `beachside inbox revoke signals --label LABEL`. These actions leave inbox history in place. Ordinary restarts reuse the stored route and do not renew a no-expiry subscription. After a prolonged outage, check for a gap, suspended delivery or termination. Replay retained events explicitly when needed.

## Test without a model

Run `bun test examples/inbox-hermes` for the CLI fixtures. In an environment with [Hermes](https://github.com/NousResearch/hermes-agent/tree/30103e8aad4ef19841a7594f8df97e31ffbb95d7) installed, run `python examples/inbox-hermes/interop.py`. The latter uses an isolated profile and an actual loopback Hermes webhook gateway. It simulates the remote MCP server and intercepts model admission. It checks signed verification, no-expiry storage, restart, bad signatures, live prompt replacement without a second subscription, and termination. The adapter uses internal Hermes subscription helpers, so rerun it when updating Hermes.
