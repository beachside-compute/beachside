# @beachside/cli

## 0.36.0

### Minor Changes

- [#495](https://github.com/beachside-compute/beachside/pull/495) [`d32afb5`](https://github.com/beachside-compute/beachside/commit/d32afb5a76e2a41e3651721b6e1d821b2a23ebf8) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use `beachside workflow trust --event issues` to preview and approve an issue workflow's access to selected integrations on the default branch.

## 0.35.1

### Patch Changes

- Updated dependencies [[`55f44b5`](https://github.com/beachside-compute/beachside/commit/55f44b5681f4ab9bf94774e5be0cdb5df45b9114)]:
  - beachside@0.33.2

## 0.35.0

### Minor Changes

- [#483](https://github.com/beachside-compute/beachside/pull/483) [`5351204`](https://github.com/beachside-compute/beachside/commit/535120472991ec8212b37b3bafe5a89a469edc1c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Return intake and MCP connection details on inbox creation. Generate reader tokens in the OS keychain and let scripts claim and acknowledge events using the saved reference.

- [#480](https://github.com/beachside-compute/beachside/pull/480) [`f449e5b`](https://github.com/beachside-compute/beachside/commit/f449e5b8f489685929a4eb8da09e097045fc926c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Accept complete JSON webhooks or select optional and nested fields. Edit an inbox source with `beachside inbox update` while keeping the URL and event history.

- [#464](https://github.com/beachside-compute/beachside/pull/464) [`33d1493`](https://github.com/beachside-compute/beachside/commit/33d14935a01c4f675a1a2b95b84e67bfea404a94) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use `beachside inbox` on a Cloud deployment with managed inboxes to collect custom JSON, GitHub or Sentry events. Owners and developers can inspect activity by delivery mode. Owners can preview changes, connect MCP readers and HTTPS receivers, and replay deliveries. Scripts can claim and acknowledge work with a reader token.

- [#479](https://github.com/beachside-compute/beachside/pull/479) [`62d8e09`](https://github.com/beachside-compute/beachside/commit/62d8e09d9eb2768c50239aa365ccd9f9f775d1f0) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Manage Cloud inboxes from agents and CI with scoped organization keys. Apply changes in a single command or use `--dry-run` to preview them. Connect public HTTPS receivers by hostname, IPv4 or IPv6 with custom ports. The SDK now returns the key ID when available from `tokenInfo()`.

### Patch Changes

- [#482](https://github.com/beachside-compute/beachside/pull/482) [`256301d`](https://github.com/beachside-compute/beachside/commit/256301d7194ecd78dd7cfcbdce501c5ef94be28b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Allow Sentry inbox previews without an optional GitHub repository mapping.
- Updated dependencies [[`62d8e09`](https://github.com/beachside-compute/beachside/commit/62d8e09d9eb2768c50239aa365ccd9f9f775d1f0)]:
  - beachside@0.33.1

## 0.34.0

### Minor Changes

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside create` and `beachside run` take `--idle <duration>` to sleep an idle sandbox, `--wake-on-request` to require that a preview request wakes it, and `--ttl none` to keep a sandbox until you remove it, where the provider allows. New `beachside preview <sandbox> <port>` prints the URL for a port and whether a request wakes the sandbox, and `beachside inspect` shows how the sandbox sleeps.

- [#452](https://github.com/beachside-compute/beachside/pull/452) [`79800c2`](https://github.com/beachside-compute/beachside/commit/79800c26998739864421006ac69f3d534116076d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use `beachside workflow inspect owner/repo --json` to see the selected broker, available connections and existing GitHub Actions trust for a repository.

- [#453](https://github.com/beachside-compute/beachside/pull/453) [`48ac2ad`](https://github.com/beachside-compute/beachside/commit/48ac2adc2697a93c7b97772009031c2d54ff8ef1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Preview a missing GitHub Actions trust rule with `beachside workflow trust` and apply the reviewed scope without replacing an existing rule.

### Patch Changes

- [#462](https://github.com/beachside-compute/beachside/pull/462) [`74cb32d`](https://github.com/beachside-compute/beachside/commit/74cb32d9c2b936f8d3f7bf4596b9c973d30c5d50) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Pin the reviewed workflow policy version during trust creation when the broker supports conditional changes, and warn when coordination with other administrators is needed.

- [#451](https://github.com/beachside-compute/beachside/pull/451) [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `detach()` on a process rejects with `UNSUPPORTED`, and changes nothing, where the provider would end the process once you disconnect. Adapters report this with `detachProblem`.

- [#455](https://github.com/beachside-compute/beachside/pull/455) [`05402ee`](https://github.com/beachside-compute/beachside/commit/05402ee71efd8ab47126f901cb5fb6fe0280a094) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The CLI guide points coding agents to the shared recipe skill for setting up and changing PR review.
- Updated dependencies [[`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279), [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45)]:
  - beachside@0.33.0
  - @beachside/adapter@0.29.0

## 0.33.1

### Patch Changes

- [#440](https://github.com/beachside-compute/beachside/pull/440) [`a484156`](https://github.com/beachside-compute/beachside/commit/a4841560726371740ef8f2f48cf1f18f9bd48c56) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Delegate CLI guest OTLP trace environment injection to the SDK (`autoGuestTrace: true`), add `cloud.onTraceToken` and `runSetup({ trace })` to the SDK, and collapse `packages/cli/src/trace.ts` to thin CLI span and policy wiring.

- [#441](https://github.com/beachside-compute/beachside/pull/441) [`a753601`](https://github.com/beachside-compute/beachside/commit/a753601893e6deae0dd1c5bdcdb05e402016f764) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Support per-call `cloud` sync options (`false` or `{ fields }`) on `sandboxes.create` and `snapshots.restore`, preserve recovery references on unknown create outcomes, export Cloud tracking helpers on `beachside/reporting`, and delegate CLI Cloud sandbox lifecycle writes to the SDK's `CloudSync`.

- [#442](https://github.com/beachside-compute/beachside/pull/442) [`d216f89`](https://github.com/beachside-compute/beachside/commit/d216f895c427bfd0ec171e6789cedc7fe306b8cc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix Cloud sandbox sync, cleanup, and tracing edge cases: keep authoritative Cloud state sync working when `state.kind: "cloud"` is paired with `BEACHSIDE_CLOUD_REPORTING=0`, `cloud.reporting: false`, or `--offline` (with tracing and reporting disabled), clean up ephemeral sandboxes and their stale `creating` Cloud rows in `beachside run` and `beachside init --try` on post-create `CLOUD_WRITE_FAILED`, avoid binding cancellable `session.ctx.signal` client-wide on `StateClient` so SIGINT cleanup still reaches Cloud, respect `trace: false` config/profile defaults and `rm --no-trace` for guest trace env injection, and guard Cloud record removals/cache drops on `destroyed` and `created.record.cloudId`.
- Updated dependencies [[`a484156`](https://github.com/beachside-compute/beachside/commit/a4841560726371740ef8f2f48cf1f18f9bd48c56), [`a753601`](https://github.com/beachside-compute/beachside/commit/a753601893e6deae0dd1c5bdcdb05e402016f764), [`98a0328`](https://github.com/beachside-compute/beachside/commit/98a032885e603d7c16f0d01534beda794c42fafb), [`d216f89`](https://github.com/beachside-compute/beachside/commit/d216f895c427bfd0ec171e6789cedc7fe306b8cc)]:
  - beachside@0.32.0

## 0.33.0

### Minor Changes

- [#434](https://github.com/beachside-compute/beachside/pull/434) [`6e6aead`](https://github.com/beachside-compute/beachside/commit/6e6aead18d59d99ee39729d406c20f446d99ac3a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Signed-in CLIs and SDK processes with a `BEACHSIDE_TOKEN` now report how long each sandbox operation took and how it ended to Beachside Cloud (no commands, file names or output). Turn it off with `BEACHSIDE_CLOUD_OPERATIONS=0` or `cloud.operations: false`.

### Patch Changes

- Updated dependencies [[`6e6aead`](https://github.com/beachside-compute/beachside/commit/6e6aead18d59d99ee39729d406c20f446d99ac3a)]:
  - beachside@0.31.0

## 0.32.4

### Patch Changes

- [#431](https://github.com/beachside-compute/beachside/pull/431) [`b732f93`](https://github.com/beachside-compute/beachside/commit/b732f9349de03febd5dad5d52eece0c966fcf68d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix SDK and CLI tracing and Cloud sync edge cases:

  - Ensure `BuiltInTracer.flush()` awaits chained batches started while an earlier batch is in-flight.
  - Allow an explicitly injected `cloud.tracer` to control spans under `BEACHSIDE_TRACES=0` (so `beachside ... --trace` exports SDK child spans under the CLI root span).
  - Retry `/fleet` lookup and fail closed (`UNAVAILABLE`, `effect: "none"`) before mutating a reopened sandbox when an earlier `/fleet` lookup failed transiently, while honoring explicit `cloud: false` opt-out and confirmed external sandboxes.
  - Avoid latching `BuiltInTracer` org-tracing enabled permanently on transient `isOrgTracingEnabled()` failures.
  - Keep `CLOUD_WRITE_FAILED` `error.reference` certified and recoverable via `client.recover()` and `diagnosticContext()`.
  - Reconcile CAS `PUT` (`If-Match`) `CONFLICT` responses after a retry when the prior attempt already committed the intended record.
  - Short-circuit CLI tracing off under `--offline` and report `off (offline)`.

- Updated dependencies [[`b732f93`](https://github.com/beachside-compute/beachside/commit/b732f9349de03febd5dad5d52eece0c966fcf68d)]:
  - beachside@0.30.1

## 0.32.3

### Patch Changes

- [#428](https://github.com/beachside-compute/beachside/pull/428) [`9279006`](https://github.com/beachside-compute/beachside/commit/92790064738ff310bca02c675091c9019dd94e11) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make Beachside Cloud sandbox state authoritative across the SDK and CLI and unify the sandbox key model:

  - Delete `CloudSync`'s in-memory pending queue, `resend()`, `pendingUpdates()`, `onPending`, and `CloudPendingEvent`.
  - Pre-check Beachside Cloud before `destroy()`, `suspend()`, and `resume()` so unreachable or refusing Cloud fails with `effect: "none"` before touching the provider.
  - Throw `BeachsideError` with `code: "CLOUD_WRITE_FAILED"`, `effect: "applied"`, `retryable: false`, and `reference` (carrying the provider sandbox reference) when a post-provider Cloud write fails.
  - Expose versioned CAS `StateClient.updateRecord()` on `beachside/reporting` and wire SDK lifecycle updates and CLI `CloudStateStore.update()` through `If-Match`.
  - Drop the 26-char client `sbx_…` ID from SDK and Cloud payloads (keeping `newSandboxId()` strictly for local `FsStateStore`), key Cloud sandbox rows by org-unique `name`, and support caller-chosen `name` on SDK `sandboxes.create({ name })`, `fork({ name })`, and `snapshot.restore({ name })`.

- [#423](https://github.com/beachside-compute/beachside/pull/423) [`61605ef`](https://github.com/beachside-compute/beachside/commit/61605ef77b9b364c5eb0d5163134fb99adf19ccb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - - `beachside`: add own `readonly retryable: boolean` property to `BeachsideError`, derived from `effect === "none"`, `outcome?.status !== "partial"`, and transient codes (`UNAVAILABLE`, `RATE_LIMIT`, `TIMEOUT`, `CAPACITY`).
  - `@beachside/cli`: delegate `BeachsideError` retryability in `describeError()` to `cause.retryable` (so pre-effect `TIMEOUT` failures now report `retryable: true` and exit 7) and update exit code 7 documentation.

- [#430](https://github.com/beachside-compute/beachside/pull/430) [`cfcbc72`](https://github.com/beachside-compute/beachside/commit/cfcbc72d7edb09257482420500f05d18a4706849) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Avoid appending `trace: <url>` to piped `stderr` on remote-passthrough commands (`exec`, `sh`, `run`) so the remote command's `stderr` stream stays byte-for-byte intact.

- [#429](https://github.com/beachside-compute/beachside/pull/429) [`0f91db7`](https://github.com/beachside-compute/beachside/commit/0f91db726d727dcc3b7f9c9f0dedc486b19a6c42) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix injected tracer opt-out checks (`cloud.trace: false`, `BEACHSIDE_TRACES=0`, `BEACHSIDE_CLOUD_REPORTING=0`), isolate per-trace tokens and `defaultSandboxId` across sequential and concurrent `BuiltInTracer.runSpan` calls, map permanent Cloud registration refusals to non-retryable `BeachsideError` codes, and pass `cloud: false` when `beachside adopt` reopens a sandbox.

- [#424](https://github.com/beachside-compute/beachside/pull/424) [`a53152b`](https://github.com/beachside-compute/beachside/commit/a53152b8d11903424aede4fef88fa1f2c7dbd7f8) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make SDK and CLI Beachside Cloud read paths forward-compatible with unknown fields and future roles while keeping outgoing write validation strict:

  - `beachside`: add tolerant `ObservedSandboxRecordRead` for `StateClient.get` and CLI projection, strip unknown fields cleanly in `observedReference` and `sandboxUsage`, and accept future workflow roles in `GitHubOidcTokenProvider`.
  - `@beachside/cli`: make persisted state record schemas (`SandboxRecord`, `ImageRecord`, `SnapshotRecord`, `SetupRecord`, `AddonRecord`, and nested metadata) and `OrgConfigBundle` read parsing tolerant of unknown fields from newer Cloud or CLI versions, accept future org roles in `/api/me`, and keep strict org-config push validation.

- [#426](https://github.com/beachside-compute/beachside/pull/426) [`bdb2579`](https://github.com/beachside-compute/beachside/commit/bdb2579553f39bbfa486cae76cc3b444eac0321a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Unify SDK and CLI tracing, trace policy, and Beachside Cloud client injection:

  - `beachside`: decouple Cloud state sync from Cloud tracing via `cloud.sync` (default `true`), allow callers to inject a resolved `StateClient` (`cloud.client`), a process-level `BuiltInTracer` (`cloud.tracer`), pre-resolved org trace defaults (`cloud.orgTraceDefault`), known sandbox metadata (`cloud.knownSandboxes` and `sandboxes.get(ref, { cloud })`), and `cloud.autoGuestTrace`; read top-level `trace` in `beachside.json` during CLI session fallback.
  - `beachside/reporting`: export the single authoritative trace-policy/env/status module (`resolveTracePolicy`, `disableTraceEnv`, `applyGuestTraceEnv`, `formatTraceStatus`, `formatTraceUrl`, `parseTraceEnvValue`, `cloudReportingDisabledReason`) and `BuiltInTracer` (`runSpan`, `stampSandboxId`, `setToken`, `requireParentSpan`), replacing the hidden `AsyncLocalStorage` root-span side-channel helpers.
  - `@beachside/cli`: replace the parallel CLI tracing engine and `AsyncLocalStorage` side channel with thin session wiring over `beachside/reporting`, injecting the CLI's resolved `StateClient`, process-level `BuiltInTracer`, and known sandbox `cloudId`s into `Beachside.connect()` and `sandboxes.get()` while passing explicit `cloud: false` when local filesystem state is active.

- Updated dependencies [[`9279006`](https://github.com/beachside-compute/beachside/commit/92790064738ff310bca02c675091c9019dd94e11), [`61605ef`](https://github.com/beachside-compute/beachside/commit/61605ef77b9b364c5eb0d5163134fb99adf19ccb), [`0f91db7`](https://github.com/beachside-compute/beachside/commit/0f91db726d727dcc3b7f9c9f0dedc486b19a6c42), [`384f614`](https://github.com/beachside-compute/beachside/commit/384f61460de773b8d87bbb2cd7d8f32230e2fe8f), [`a53152b`](https://github.com/beachside-compute/beachside/commit/a53152b8d11903424aede4fef88fa1f2c7dbd7f8), [`bdb2579`](https://github.com/beachside-compute/beachside/commit/bdb2579553f39bbfa486cae76cc3b444eac0321a)]:
  - beachside@0.30.0

## 0.32.2

### Patch Changes

- [#418](https://github.com/beachside-compute/beachside/pull/418) [`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Release the SDK, adapter, and CLI tracing and Cloud reporting updates together:

  - `@beachside/adapter`: preserve adapter setup `lifecycle.lifetimeSeconds` and network allowlist metadata on bound adapters for trace TTL and restricted-network checks.
  - `beachside`: default-on Cloud tracing when signed in, `client.flush()`, `cloud.trace`, `traceId` on `SandboxHandle` and `diagnosticContext()`, local `beachside login` session fallback, explicit GitHub Actions OIDC opt-in, sandbox-wide `OTEL_RESOURCE_ATTRIBUTES`, and `beachside/reporting` trace helpers.
  - `@beachside/cli`: bump `beachside` dependency to include the new `beachside/reporting` tracing exports alongside the CLI tracing reliability and DX improvements.

- Updated dependencies [[`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7)]:
  - @beachside/adapter@0.28.1
  - beachside@0.29.0

## 0.32.1

### Patch Changes

- [#416](https://github.com/beachside-compute/beachside/pull/416) [`3afdd2a`](https://github.com/beachside-compute/beachside/commit/3afdd2ad5b791a47c91cd3dc268619d18b7e9090) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside board` uses beachbar 0.8.0: `board guide claude-code|codex|pi` prints how each harness maps onto board commands, and `board reply --after <id>` refuses a reply when someone else wrote in the thread since that message (on a board server running beachbar 0.8.0 or later; older self-hosted servers ignore `--after`).

## 0.32.0

### Minor Changes

- [#410](https://github.com/beachside-compute/beachside/pull/410) [`6b430f8`](https://github.com/beachside-compute/beachside/commit/6b430f8846b3f333a0307c76018583afdbc422da) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside board join <name> --url <url> --token <token|->` checks an agent token and saves it under a name; agent commands then use it with `--board <name>`, so agents whose shells keep no variables, and several agents on one machine, each act as themselves. `board leave <name>` forgets it.

## 0.31.0

### Minor Changes

- [#395](https://github.com/beachside-compute/beachside/pull/395) [`0470051`](https://github.com/beachside-compute/beachside/commit/0470051335213e1709362e215990bc2bcdf5e2a5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside token create <name> [--role developer|viewer] [--expires 30|90|365|never]`, `token ls` and `token revoke <id>` manage your Beachside Cloud org's API tokens (`BEACHSIDE_TOKEN` for the SDK and CI) with your `beachside login` session and current org, so you no longer need the dashboard to get one. The new token is shown once; `--json` puts it in `data.token`.

### Patch Changes

- Updated dependencies [[`924e89e`](https://github.com/beachside-compute/beachside/commit/924e89e2a73fbd0709636a56e052933901fcfcd2)]:
  - beachside@0.28.1

## 0.30.0

### Minor Changes

- [#382](https://github.com/beachside-compute/beachside/pull/382) [`69a1e15`](https://github.com/beachside-compute/beachside/commit/69a1e15ceecea66b0a0896b5562a14dff4cac98c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Env-set `ref` values take `for` (a preset) or `hosts`, so the provider brokers them: the sandbox gets a placeholder, and create fails before any effect if the provider cannot broker. Sandbox records list each env-set secret's delivery, and `beachside inspect` shows `plain`, `brokered by <provider>` or, for grants, `brokered by Beachside`. Setups that build a cache refuse brokered values.

### Patch Changes

- Updated dependencies [[`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab)]:
  - beachside@0.28.0
  - @beachside/adapter@0.28.0

## 0.29.0

### Minor Changes

- [#372](https://github.com/beachside-compute/beachside/pull/372) [`f64cf6c`](https://github.com/beachside-compute/beachside/commit/f64cf6ccbd7cbbee428a03f8783dc66c3bff9ac1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add background CLI update checks (6-hour cache) with terminal stderr notices and an optional `update` field in `--json` success envelopes, plus `beachside upgrade [version] [--check]` with package-manager detection and duplicate-PATH shadowing warnings.

## 0.28.1

### Patch Changes

- [#365](https://github.com/beachside-compute/beachside/pull/365) [`14bee5f`](https://github.com/beachside-compute/beachside/commit/14bee5f4c06d87f7de1e0964ebad27eabfaf032c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Record `beachside init` smoke-test sandboxes through the active state store (including Beachside Cloud Fleet when signed in) and clearly show the verified key, test command (`echo "hello from Beachside"`), command output, deletion confirmation, and Fleet reporting status.

## 0.28.0

### Minor Changes

- [#359](https://github.com/beachside-compute/beachside/pull/359) [`9d4c754`](https://github.com/beachside-compute/beachside/commit/9d4c7548d4936dd602255b85e285198464761b26) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside board` is now the one board client. Self-hosted beachbar servers are added with `board server add` and work while signed in to Beachside Cloud (`--server <name>`), `board use <name|cloud>` and `board.default` pick the default backend and board, `board mcp [agent]` prints MCP setup, `create --board <name> --create-board` creates a missing board, and `BEACHBAR_URL` + `BEACHBAR_TOKEN` in the environment always win for agent commands. Board settings live under `board` in `beachside.json`, and the terminal UI is `board tui`. The CLI now needs Node 22 or newer.

## 0.27.3

### Patch Changes

- [#355](https://github.com/beachside-compute/beachside/pull/355) [`4ac9727`](https://github.com/beachside-compute/beachside/commit/4ac97275f470bef32fa90533f53d7d6436dbabf6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Board help examples use a topic-area board (`api-backend`) instead of a single fix, since a board holds a topic area or a bigger piece of work and its tasks are the small units.

- [#344](https://github.com/beachside-compute/beachside/pull/344) [`0c40fbc`](https://github.com/beachside-compute/beachside/commit/0c40fbcf6bf6894b741500069316563c00a671ab) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Strip Base64 padding without a regular expression when registering credentials for CLI redaction.

## 0.27.2

### Patch Changes

- [#341](https://github.com/beachside-compute/beachside/pull/341) [`0beb2de`](https://github.com/beachside-compute/beachside/commit/0beb2de9112d018c416dc7091fd4ce71b4b064fa) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Refresh the bundled `beachside-cli` agent skill to cover Beachside Cloud (sole org state store, org config/env sets, hosted broker, hosted boards), `suspend`/`resume`, updated Rex/Herdr commands, and cleaner scannable sections.

## 0.27.1

### Patch Changes

- [#340](https://github.com/beachside-compute/beachside/pull/340) [`fa19265`](https://github.com/beachside-compute/beachside/commit/fa19265a8bcd3c3997fcf265377e10131d8cf96a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Update `@beachside/credential-client` to 0.10.0, so `--grant` with a Gemini integration sets `GEMINI_BASE_URL`, `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`, and `beachside broker integration create --provider gemini` works.

- [#338](https://github.com/beachside-compute/beachside/pull/338) [`5d02541`](https://github.com/beachside-compute/beachside/commit/5d0254170e1f23019fc019b7714587716dedc5b6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Stop pinning `beachside adapter add` to the CLI version and drop `version-mismatch` from `beachside adapter ls` so official provider adapters can version independently of `@beachside/cli`.

- [#338](https://github.com/beachside-compute/beachside/pull/338) [`5d02541`](https://github.com/beachside-compute/beachside/commit/5d0254170e1f23019fc019b7714587716dedc5b6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside cp` no longer leaves a `.part` file, or with `--no-clobber` a new local file, behind when a download fails right away.

## 0.27.0

### Minor Changes

- [#331](https://github.com/beachside-compute/beachside/pull/331) [`cdc07f4`](https://github.com/beachside-compute/beachside/commit/cdc07f422c9e7e9baf08e5873110981e9958c76c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Remove the `@beachside/runloop` adapter package and CLI/documentation references now that Runloop has wound down.

- [#329](https://github.com/beachside-compute/beachside/pull/329) [`0cd413d`](https://github.com/beachside-compute/beachside/commit/0cd413d964ab0579807a7895fa7824d0772dfd11) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the `@beachside/render` adapter for Render Sandboxes (lifecycle, binary exec with finite stdin, durable processes, atomic files and streaming directories, blocked egress and HTTPS host allowlists, public previews, memory-preserving suspend/resume, filesystem/runtime snapshots, and OCI image imports).

### Patch Changes

- [#326](https://github.com/beachside-compute/beachside/pull/326) [`e756e20`](https://github.com/beachside-compute/beachside/commit/e756e20f7f88b63a64bc7ef87e4a7a826973479e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside providers` and `beachside init` list supported adapters before experimental ones, in the docs' order, and mark Runloop experimental and winding down.
- Updated dependencies [[`cdc07f4`](https://github.com/beachside-compute/beachside/commit/cdc07f422c9e7e9baf08e5873110981e9958c76c), [`0cd413d`](https://github.com/beachside-compute/beachside/commit/0cd413d964ab0579807a7895fa7824d0772dfd11)]:
  - beachside@0.27.0
  - @beachside/adapter@0.27.0

## 0.26.0

### Minor Changes

- [#323](https://github.com/beachside-compute/beachside/pull/323) [`e32b29b`](https://github.com/beachside-compute/beachside/commit/e32b29b716a35bcf5b0c0d688e0db5084c315d2a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside board` and `create --board` use your Beachside Cloud org's hosted boards when the CLI is signed in, with no local setup and nothing saved to disk. `create --board <name>` mints the sandbox's token through the cloud API and `rm`, `run` and `gc` revoke it there; `board ls`, `show`, `create`, `archive`, `rm`, `usage`, `set`, `guard` and `token mint|ls|revoke` call the cloud API; `board tui <name>` and beachbar's agent commands (`task add`, `post`, `read`, ...) run as you with a 12-hour session token that is revoked when the command ends. Words with no hosted equivalent (`use`, `login`, `mcp`, `token renew`) fail and say so. Signed out, `beachside board` still runs beachbar against your self-hosted boards, and `board tui <name>` is new there too, as `watch --board <name>`.

### Patch Changes

- [#324](https://github.com/beachside-compute/beachside/pull/324) [`ed176a9`](https://github.com/beachside-compute/beachside/commit/ed176a9ffb0b74ab04dcdffa26387f8ff0b6fd3f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Mark Archil supported and Vercel experimental in `beachside providers` and `init`, matching the provider support matrix.
- Updated dependencies []:
  - @beachside/adapter@0.26.0
  - beachside@0.26.0

## 0.25.0

### Minor Changes

- [#316](https://github.com/beachside-compute/beachside/pull/316) [`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report each sandbox's size and region to Beachside Cloud for cost estimates. The CLI and the SDK's cloud sync send optional `resources` (`{ vcpus, memoryMiB }`, observed through `SandboxInfo.resources` when the adapter reads it, else as requested) and `region` (the provider's own label) when they confirm a create. New `beachside suspend` and `beachside resume` commands use the provider's native suspension and record the sandbox as `suspended` while it sleeps; the SDK reports a confirmed `suspend()` and `resume()` on sandboxes it created the same way. Bound adapters expose the `resources` and `region` their config asks for, so the SDK can fall back to them. `fleetStatus("suspended")` is `"sleeping"`, as in the fleet. Needs a Beachside Cloud that accepts these fields.

### Patch Changes

- Updated dependencies [[`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849)]:
  - beachside@0.25.0
  - @beachside/adapter@0.25.0

## 0.24.0

### Minor Changes

- [#315](https://github.com/beachside-compute/beachside/pull/315) [`56fafa1`](https://github.com/beachside-compute/beachside/commit/56fafa1dfb67f4fb64beab67da4d7c4aa3ad5bfe) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Support GitHub Actions OIDC authentication with Beachside Cloud without storing `BEACHSIDE_TOKEN`. Trusted workflows with `permissions: { id-token: write }` automatically exchange their GitHub OIDC token for a short-lived `bsw_` workflow token (auto-refreshed before expiry) for SDK Cloud sync, CLI org-wide Cloud state, and hosted credential broker grants, while untrusted workflows in implicit auto-detect mode fall back cleanly to local-only mode.

### Patch Changes

- [#312](https://github.com/beachside-compute/beachside/pull/312) [`64b66a6`](https://github.com/beachside-compute/beachside/commit/64b66a65905d76b299b2ac10e36b8a7e32796441) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The CLI signs in to Beachside Cloud with an org API token in `BEACHSIDE_TOKEN`, as the SDK does, so CI jobs report their sandboxes to the org's fleet without `beachside login`.
- Updated dependencies [[`56fafa1`](https://github.com/beachside-compute/beachside/commit/56fafa1dfb67f4fb64beab67da4d7c4aa3ad5bfe)]:
  - beachside@0.24.0
  - @beachside/adapter@0.24.0

## 0.23.0

### Minor Changes

- [#310](https://github.com/beachside-compute/beachside/pull/310) [`22a9513`](https://github.com/beachside-compute/beachside/commit/22a9513e02555751bd675e125804f56e36e816c4) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Signed in to Beachside Cloud, the CLI keeps the last record it saw for each sandbox under `~/.config/beachside/cloud-cache` (per cloud address and org). `exec`, `sh`, `inspect`, `cp`, `push` and `cat` find the sandbox from a copy younger than 5 minutes without asking Beachside Cloud; an older copy is never used, and each cached lookup and `ls` deletes expired copies from disk. Every write still goes to Beachside Cloud, `ls` always asks it and drops copies of sandboxes it no longer has, `archive` drops the archived sandbox's copy and `logout` deletes the cache. When the provider says a cached sandbox is gone, the CLI drops the copy and says so.

- [#305](https://github.com/beachside-compute/beachside/pull/305) [`40c3811`](https://github.com/beachside-compute/beachside/commit/40c3811b39cde0f432e496d61c29ac374ff1a8f5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Beachside Cloud sync registers each sandbox before the provider sees it. Signed in with an org, `beachside create` and `run` register first and fail with one line, before anything is created, when Beachside Cloud cannot be reached or refuses; they confirm the sandbox as running (or failed) afterwards. `rm` destroys at the provider first and then deletes the record. Every call goes through one retry policy (3 attempts, 4 s each, 15 s overall; only connection failures, timeouts, 429 and 5xx are retried), printing one line per retry. An update that cannot be delivered is kept as pending on disk, per org, with a warning that names what is out of step; `create`, `rm`, `ls` and `whoami` resend it, and the new `beachside sync [name]` resends it now. `ls` marks pending sandboxes, and `beachside archive <name|sbx_id>` archives a fleet row without touching the provider.

  In the SDK, `Beachside.connect` turns on the same register-first create, fork and restore, confirm, and delete-after-destroy when an org API token is set (`BEACHSIDE_TOKEN` or `cloud.token`), with `cloud: { retries, timeoutMs, onRetry, onPending }`; `cloud: false` or `BEACHSIDE_CLOUD_REPORTING=0` turns it off. `beachside/reporting` gains the retry policy, the `failed` status and the fleet, seen, archive and token calls, and drops the fire-and-forget `SandboxReporter`, which nothing outside the CLI used. `StateClient` takes `retry` in place of `timeoutMs`, and `findOrg` as an alternative to `org`.

### Patch Changes

- [#302](https://github.com/beachside-compute/beachside/pull/302) [`42c8466`](https://github.com/beachside-compute/beachside/commit/42c84669a1e6659c0ee123866021b6785fa0033f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside login`, `logout`, `whoami` and `org ls|use` sign the CLI in to Beachside Cloud with a code you approve in a browser on any device. Signing in is optional; every other command works as before without it.

- [#304](https://github.com/beachside-compute/beachside/pull/304) [`00f75c1`](https://github.com/beachside-compute/beachside/commit/00f75c1d24e20492d252cd4036c3eb6bcfce51e1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Signed in to Beachside Cloud, the CLI reports the sandboxes it creates and removes to the current org's fleet: name, status, provider, labels, image and the provider's reference, never keys or commands. Turn them off with `cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`. The reporting client and its HTTP contract are in `beachside/reporting`.

- [#308](https://github.com/beachside-compute/beachside/pull/308) [`ad1ed70`](https://github.com/beachside-compute/beachside/commit/ad1ed70f741f947e2bfe03fb1182e9d58be50e4a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - When signed in to Beachside Cloud (`beachside login`) with an active org and no self-hosted brokers configured, `--grant` and `beachside broker` automatically default to the org's hosted credential broker under the reserved name `cloud` using short-lived issuer JWTs. Existing self-hosted broker defaults are preserved, `beachside broker use cloud` switches between self-hosted and hosted brokers, and hosted broker administration commands point to the Beachside Cloud dashboard.
- Updated dependencies [[`00f75c1`](https://github.com/beachside-compute/beachside/commit/00f75c1d24e20492d252cd4036c3eb6bcfce51e1), [`40c3811`](https://github.com/beachside-compute/beachside/commit/40c3811b39cde0f432e496d61c29ac374ff1a8f5)]:
  - beachside@0.23.0
  - @beachside/adapter@0.23.0

## 0.22.1

### Patch Changes

- [#292](https://github.com/beachside-compute/beachside/pull/292) [`9557cdc`](https://github.com/beachside-compute/beachside/commit/9557cdc95a4be7b59a596bcf44210f4eaa8304ba) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside broker` gains canary tokens and alert destinations, including email alerts: `beachside broker canary issue|list|show|revoke` and `beachside broker alert add slack|webhook|email`. Email alerts need a broker deployed with `BROKER_EMAIL_FROM` on a domain onboarded to Cloudflare Email Sending.
- Updated dependencies []:
  - @beachside/adapter@0.22.1
  - beachside@0.22.1

## 0.22.0

### Minor Changes

- [#274](https://github.com/beachside-compute/beachside/pull/274) [`e4c9f8c`](https://github.com/beachside-compute/beachside/commit/e4c9f8c69ff75bac7a6b0b5d24fab617f237d6f7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `beachside board`, which runs the beachbar agent message board's own commands, and `create --board <name>`, which mints a beachbar token for the new sandbox, sets `BEACHBAR_URL` and `BEACHBAR_TOKEN` in its environment, and revokes the token on `rm`.

- [#278](https://github.com/beachside-compute/beachside/pull/278) [`f78b2e0`](https://github.com/beachside-compute/beachside/commit/f78b2e03c2e78a26f5b31f4e605b43958fa2cd06) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside board` and `create --board` now use beachbar's library, which ships with the CLI, so there is no separate `beachbar` install. Minting, revoking and `beachside board ...` run in process; `BEACHSIDE_BEACHBAR` is no longer used.

### Patch Changes

- [#281](https://github.com/beachside-compute/beachside/pull/281) [`d56ddd3`](https://github.com/beachside-compute/beachside/commit/d56ddd3d50f4adb1002621905a10b72797915849) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside broker` management commands refuse `--url`, so saved broker keys only go to the configured broker. Use `--broker <name>` to pick one.
- Updated dependencies []:
  - @beachside/adapter@0.22.0
  - beachside@0.22.0

## 0.21.1

### Patch Changes

- [#270](https://github.com/beachside-compute/beachside/pull/270) [`5d8b17b`](https://github.com/beachside-compute/beachside/commit/5d8b17bdd5ca6ed763c8d2a24384a57e124c0cf7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Run on every Node 20 release again. The bundled prompt library imported `styleText` from `node:util`, which only exists from Node 20.12, so the CLI failed to start on older Node 20 releases such as the one in E2B's default template. The build now routes that import through a small fallback.
- Updated dependencies []:
  - @beachside/adapter@0.21.1
  - beachside@0.21.1

## 0.21.0

### Patch Changes

- [#269](https://github.com/beachside-compute/beachside/pull/269) [`c352207`](https://github.com/beachside-compute/beachside/commit/c352207bb1a5725bdab6a5535a9a9113f0d07084) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The CLI no longer prints a profile's credentials or a broker key when an adapter, provider or broker quotes them in an error. Resolved credential values, and their base64 and URL-encoded forms, are replaced with `[redacted]` in every message, `--json` envelope, progress status line and crash report the CLI writes. Remote command output is passed through untouched.

  The CLI runs on every Node 20 release again: `beachside broker add --deployment` used `node:util` `parseEnv`, which Node before 20.12 lacks (for example the Node 20.9 in E2B's default template), so the CLI failed to start there. It now reads the file with the same parser as `--env-file`.

- [#266](https://github.com/beachside-compute/beachside/pull/266) [`d53baaf`](https://github.com/beachside-compute/beachside/commit/d53baaf7afa61bbbebd2604ee48d0b49d056891a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `create --grant` refuses before asking the broker when the provider has no sandbox-wide env (boxd today), instead of minting a grant and failing with an unrelated env error. `broker add` creates a `--config` / `BEACHSIDE_CONFIG` file that does not exist yet. `sh <sandbox> -` reads the script from stdin.
- Updated dependencies [[`9fa2cea`](https://github.com/beachside-compute/beachside/commit/9fa2cea1f94d85f4e5b065245343fe4e726e7867)]:
  - beachside@0.21.0
  - @beachside/adapter@0.21.0

## 0.20.0

### Minor Changes

- [#265](https://github.com/beachside-compute/beachside/pull/265) [`51a205f`](https://github.com/beachside-compute/beachside/commit/51a205ff29ba544859a9ce1268afdd3ab301d9a5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Credential broker grants are easier to use and last longer.

  - SDK: pass a grant with `grant:` on `sandboxes.create()` and `sandboxes.with()` (`credentials:` still works and is deprecated). `box.grant()` reports the grant's integrations, variables and expiry, and `box.renewGrant({ ttlSeconds })` extends it up to 7 days. Refused grants say how to fix them.
  - CLI: `beachside broker add|ls|use|rm` connects the CLI to a broker, and `beachside broker status|integration|issuer|grant ...` manages it. `beachside create --grant <integration>` puts a grant in the sandbox's environment, so every later command and server sees it; `inspect` shows it, `beachside broker grant renew <sandbox>` extends it, and `rm` revokes it.

### Patch Changes

- [#258](https://github.com/beachside-compute/beachside/pull/258) [`98df2b8`](https://github.com/beachside-compute/beachside/commit/98df2b8ee3cd7609892aea88b6d770c251a744ac) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Clearer Archil errors and setup hints from the 0.19.0 smoke test:

  - A lifetime over the plan's cap (the Free plan's 30 minutes) is now `INVALID_ARGUMENT` with the cap named, instead of "sandbox is unsupported". The CLI hint suggests a shorter `--ttl`.
  - When `--with` meets a provider that cannot give internet access (Archil's Free plan), the CLI says `--with` needs a plan or tier with internet access, since no other network policy can run it.
  - Archil's setup lists its regions: `beachside init` offers them as choices, and `beachside providers`, `profile` output, missing-profile errors and `init` flag errors name them.
  - `--with herdr` renames a sandbox whose hostname is its private IP (Archil) to its tailnet name, so Herdr no longer lists the host as "192".

- Updated dependencies [[`51a205f`](https://github.com/beachside-compute/beachside/commit/51a205ff29ba544859a9ce1268afdd3ab301d9a5), [`9aa873a`](https://github.com/beachside-compute/beachside/commit/9aa873a44e1ae2e6c7e1765b7dc86ff9a9e2e563)]:
  - beachside@0.20.0
  - @beachside/adapter@0.20.0

## 0.19.0

### Minor Changes

- [#253](https://github.com/beachside-compute/beachside/pull/253) [`a1426a9`](https://github.com/beachside-compute/beachside/commit/a1426a9fca72ae2767ae00745a2c73a6ea99a5c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the separately installed Upstash Box adapter for ephemeral and regular boxes, with live commands, binary files, snapshots, previews, and reopening by Box ID.

### Patch Changes

- Updated dependencies [[`27307c6`](https://github.com/beachside-compute/beachside/commit/27307c618714fa6103901f8f31136faee3ffa3ff), [`519d61a`](https://github.com/beachside-compute/beachside/commit/519d61ae9a27be2b0fdc148fdaf63c00b2f9a682), [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62)]:
  - beachside@0.19.0
  - @beachside/adapter@0.19.0

## 0.18.0

### Minor Changes

- [#247](https://github.com/beachside-compute/beachside/pull/247) [`26437cc`](https://github.com/beachside-compute/beachside/commit/26437ccc396b52b4ec463279e37695e5cdb15193) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `create --with rex` saves the instance as a `rex hosts` label (`rex -S beachside-<name>`) when a local Rex CLI is available, and `rm` removes it again. The Rex app still needs Add Remote Host…, and the connection address is always printed.

### Patch Changes

- Updated dependencies [[`720d4f7`](https://github.com/beachside-compute/beachside/commit/720d4f73b6a8108ac4621407fe5076393fd9b535)]:
  - @beachside/adapter@0.18.0
  - beachside@0.18.0

## 0.17.1

### Patch Changes

- [#242](https://github.com/beachside-compute/beachside/pull/242) [`e7e09ea`](https://github.com/beachside-compute/beachside/commit/e7e09ea9bc5367539584de25adf84a2f17e232c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The command `beachside init` prints to repeat a setup no longer adds `--store config`, which is now the default.
- Updated dependencies []:
  - @beachside/adapter@0.17.1
  - beachside@0.17.1

## 0.17.0

### Minor Changes

- [#240](https://github.com/beachside-compute/beachside/pull/240) [`34cb393`](https://github.com/beachside-compute/beachside/commit/34cb393984e456ddd1be126829db01e16f906ccd) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside init` now keeps pasted or piped keys in `beachside.json` (mode 0600) by default on every platform, and the guided setup no longer asks where to store them. The OS keychain is still available with `--store keychain`, and existing `keychain://` references keep working.

### Patch Changes

- [#239](https://github.com/beachside-compute/beachside/pull/239) [`699767e`](https://github.com/beachside-compute/beachside/commit/699767e231438d07da53dba3c914129297205d19) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside init` now sends the same basic usage event as other commands, recording whether it ran as the guided setup or from flags. Provider keys, settings and other values are never sent.
- Updated dependencies []:
  - @beachside/adapter@0.17.0
  - beachside@0.17.0

## 0.16.1

### Patch Changes

- Updated dependencies [[`eb6a6ac`](https://github.com/beachside-compute/beachside/commit/eb6a6acf64a24a3e9a0d8a820f76926c801a03ea)]:
  - beachside@0.16.1
  - @beachside/adapter@0.16.1

## 0.16.0

### Minor Changes

- [#225](https://github.com/beachside-compute/beachside/pull/225) [`03a37c4`](https://github.com/beachside-compute/beachside/commit/03a37c4b7ed01184a463dd48c8eb5e09f0679f89) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `create --with herdr` now targets herdr-core, the server behind the Herdr app. Its connect line (`data.addons[].connect`) is `hc machine add <user>@<address> --temp --install --name <sandbox>` (without `--name` when herdr-core would refuse the sandbox's name), which adds the sandbox to the Herdr sidebar as a short-lived machine, instead of the Herdr TUI command `herdr --remote ssh://<user>@<address>`, which still works with the same address. `rm` and `gc` print the `hc machine rm <name>` that forgets it, finding the name with `hc machine ls` by the machine's address, and the `ssh-keygen -R <address>` that drops the host key ssh saved. The add-on also makes any host key the sandbox's `/etc/ssh` lacks with `ssh-keygen` before Tailscale starts, then reads the keys Tailscale SSH serves: `create` prints the ED25519 fingerprint to check at ssh's first-connect prompt, and JSON lists the keys as `known_hosts` lines in `knownHosts`. Host keys can change after `create`, so `inspect` reads a running sandbox's keys again, saves any that changed and says so with the old and new fingerprints.

  Program status (OSC 7501) is now on by default inside herdr-core terminals as well as Rex. Outside Rex it reports the root record, the only one the Herdr app shows, instead of a record with `id=beachside`.

- [#226](https://github.com/beachside-compute/beachside/pull/226) [`4f6ad78`](https://github.com/beachside-compute/beachside/commit/4f6ad7836c2f10c3cbcf7c02adbb7428052e2702) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside init` sets up providers. In a terminal it is a guided setup: pick several providers at once, paste each key (hidden), answer the adapter's own questions, keep new keys in the OS keychain, check that every provider accepts its key, try a sandbox on each, and save one profile per provider with one default. Everywhere else, and with `--json`, `--no-input`, `BEACHSIDE_NO_INPUT=1` or `CI`, it never asks: `beachside init <provider> --api-key env:NAME --set key=value` does the same job, exits 2 with `error.known.missing` when an answer is missing, and saves nothing when the provider rejects the key. The guided setup prints those commands at the end.

  Credentials can now be `keychain://service/account` references, read from the macOS Keychain or a Linux Secret Service keyring. Adapter setup gains `defaults`, config a new profile starts with; Daytona's starts on the `daytona-small` image.

### Patch Changes

- Updated dependencies [[`4f6ad78`](https://github.com/beachside-compute/beachside/commit/4f6ad7836c2f10c3cbcf7c02adbb7428052e2702)]:
  - @beachside/adapter@0.16.0
  - beachside@0.16.0

## 0.15.0

### Minor Changes

- [#211](https://github.com/pandemicsyn/beachside/pull/211) [`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Adapters can declare `setup`: the environment variable for each credential and config setting, a description, and a link to where a person gets it when there is one. `alternatives` lists credentials that stand in for each other (exe.dev takes an API key or an SSH key). Every official adapter now declares its own, and the CLI reads them from the installed adapter instead of keeping its own table, so third-party adapters that declare `setup` get environment-only settings too. Missing-setting errors and `beachside providers` link to where each value comes from, and `providers` lists the profiles that use each provider. Its JSON rows add `known` (false when the adapter failed to load or declares no setup, in which case `missingEnv` is empty and the text says the settings are unknown) and `needs`, with each missing value's description and link.

  New `beachside profile ls | show | use | rm` commands list profiles, explain where each setting comes from without revealing credentials, change the default and remove profiles. `profile show` reports `ready` (true, false, or null when the adapter declares no setup) and what the profile still `needs`. `use` and `rm` rewrite `beachside.json` atomically under a lock, keeping its file mode. `profile rm` refuses while stored sandboxes, snapshots or images use the profile, unless `--force`.

  `beachside.json` has a published JSON Schema (https://beachside.run/schema/beachside.json, also printed by `beachside schema config`), and the file accepts a `$schema` key so editors can complete and check it. The schema requires each profile to name a `provider` or a `module`.

  `beachside doctor` now checks that the provider accepts the credentials with one read of its sandbox listing. A rejected key exits 5 (`UNAUTHENTICATED` or `FORBIDDEN`) with the profile name and where to get a new key, here and on any command that connects, instead of an internal error with an unknown outcome.

  `beachside providers` no longer marks boxd and Freestyle experimental, and lists providers in the docs' order.

- [#214](https://github.com/pandemicsyn/beachside/pull/214) [`6e1eb14`](https://github.com/pandemicsyn/beachside/commit/6e1eb1460750c0b9a9889764eaca0bb27e0d17f3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Collect basic CLI command usage in a dedicated PostHog project by default, with persistent telemetry controls, environment opt-outs, no collection in CI unless explicitly enabled, and tightly limited payloads. SDK and provider packages do not send product telemetry.

- [#212](https://github.com/pandemicsyn/beachside/pull/212) [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Sandboxes now reach the internet unless you ask otherwise. boxd, E2B, Vercel, Modal, Runloop, Freestyle and Archil default to `network: "internet"` instead of `blocked`; set `network: "blocked"` or an allowlist to restrict egress. Daytona keeps its tier-managed `daytona-default`. Boat and exe.dev no longer require `network: "internet"` in setup, and the CLI no longer needs `BOAT_NETWORK` or `EXE_NETWORK`; `BOXD_NETWORK`, `RUNLOOP_NETWORK`, `FREESTYLE_NETWORK` and `ARCHIL_NETWORK` stay optional, for `blocked` or (Archil Free plan) `archil-managed`. An adapter that declares no `defaultNetworkPolicy` now defaults to `internet`, or to its only policy when `supports.network` lists one. Connections that relied on the old blocked default and reopen sandboxes created that way should set `network: "blocked"` explicitly.

### Patch Changes

- [#215](https://github.com/pandemicsyn/beachside/pull/215) [`bf12adc`](https://github.com/pandemicsyn/beachside/commit/bf12adc9ed44d977034b6bd5c7af7f98130c6918) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Prevent macOS tar from adding AppleDouble metadata entries that can break recursive downloads. Directory copies preserve file contents, permission bits and links without host-specific extended metadata.
- Updated dependencies [[`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9), [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6)]:
  - @beachside/adapter@0.15.0
  - beachside@0.15.0

## 0.14.0

### Minor Changes

- [#204](https://github.com/pandemicsyn/beachside/pull/204) [`6f3a1fc`](https://github.com/pandemicsyn/beachside/commit/6f3a1fc4a66eed9d078b5bb6075c837b754e4113) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the experimental `@beachside/exe-dev` adapter for exe.dev VMs, built on exe.dev's official `@exedev/sdk`. It connects with an API token, an Ed25519 SSH key that signs short-lived tokens locally, or both; creates tagged VMs from OCI images (default `exeuntu`) with whole-vCPU sizes, the account's default placement, standalone VMs or a named pool, labels kept in the VM comment and create-time environment variables; runs argv and shell commands with exact output bytes, finite stdin and a truncation bound; streams processes with byte output, piped stdin, signals, status and reopening; reads and writes files of any size with streams, no-clobber writes, copy, move and metadata; pauses and resumes VMs with their memory; forks a VM with `cp`; and returns protected previews with a signed token header or public previews. A create whose response is lost is found again by its name instead of being resent. The CLI gains an `exe-dev` provider that reads `EXE_API_KEY` and `EXE_NETWORK=internet`.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.14.0
  - beachside@0.14.0

## 0.13.0

### Minor Changes

- [#197](https://github.com/pandemicsyn/beachside/pull/197) [`3ab2e60`](https://github.com/pandemicsyn/beachside/commit/3ab2e6044ff20ed4c672c6ab208ba5dba940d6d6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd moves to `@boxd-sh/sdk` 0.3.0 and gains blocked egress, labels and regions. `network` now defaults to `blocked`, which sets the machine's native egress allowlist to `none` before Beachside hands it out; set `network: "internet"` (or `BOXD_NETWORK=internet` in the CLI) for open egress. `create({ labels })` and `restore({ labels })` set boxd machine labels, and `sandboxes.list()` returns them. A new `region` setting (`BOXD_REGION` in the CLI) sends machine, disk and snapshot calls to that boxd region.

### Patch Changes

- Updated dependencies [[`f95dce3`](https://github.com/pandemicsyn/beachside/commit/f95dce3c58353ed8ea14b23c5205f1619e4e374b), [`9e3ab39`](https://github.com/pandemicsyn/beachside/commit/9e3ab396c38a718c9f26693073d6b6c93ad80972), [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383)]:
  - @beachside/adapter@0.13.0
  - beachside@0.13.0

## 0.12.0

### Minor Changes

- [#190](https://github.com/pandemicsyn/beachside/pull/190) [`3560e72`](https://github.com/pandemicsyn/beachside/commit/3560e722369b48b64d3a689b784c200e0229f85e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the experimental `@beachside/archil` adapter for Archil Sandboxes, built on Archil's official `disk` SDK. It creates persistent Firecracker microVMs from OCI images or built image ids in a chosen region, with blocked egress by default (or Archil's managed allowlist on the Free plan), exact sizes and create-time environment variables; runs argv and shell commands with exact output bytes, finite stdin and a truncation bound; streams processes with byte output, piped stdin, signals, status and reopening; opens terminals on Archil's native PTY; reads and writes files of any size with streams, no-clobber writes, copy, move and metadata; pauses and resumes sandboxes with their memory, or stops and cold-boots them; renews the session deadline; captures memory-and-disk or disk-only snapshots as forks of a retained holder sandbox; builds images; manages Archil disks as volumes and mounts them at create; and returns protected previews with a token header or public previews. A create whose response is lost is found again by its name instead of being resent. The CLI gains an `archil` provider that reads `ARCHIL_API_KEY`, `ARCHIL_REGION` and an optional `ARCHIL_NETWORK` (`internet` or `archil-managed`).

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.12.0
  - beachside@0.12.0

## 0.11.0

### Minor Changes

- [#187](https://github.com/pandemicsyn/beachside/pull/187) [`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Setup scripts: `create` and `run` take `--setup <name|path>`, `--setup-cmd '<shell>'`, `--startup <path>` and `--startup-cmd '<shell>'`, which run in the new sandbox once it starts.

  - **Named setups:** `setups` in `beachside.json` defines reusable setups with `extends`, `network` and `env`, and a profile's `setup` list applies by default (`--no-default-setup` skips it). `beachside setup ls` lists them.
  - **Startup:** startup steps run at create and again after every `create --snapshot` restore.
  - **Failures:** a failed step exits 9 with `SETUP_FAILED`. `create` keeps the sandbox, or removes it with `--rm-on-failure`; the record shows each step's outcome.
  - **Rerun:** `beachside setup <sandbox>` reruns only the missing steps, and `--force` reruns everything.
  - **Add-ons:** `--with` installs its servers through the same setup engine.

  Setup caches: a setup with `"cache": true` (or `create --cache`) is snapshotted after setup and before startup. The next create with the same setup restores it and runs only `cache: false` steps and startup.

  - **The key** covers the provider, scope, profile, image, every step and the files in `cache.files`.
  - **Freshness:** caches go stale after `maxAge` (7 days by default) and are rebuilt on the next create.
  - **Secrets:** a setup whose env holds secrets is refused unless it sets `secrets: "allow"`.
  - **Commands:** `beachside setup cache ls|rm|prune` manages caches, and `gc` prunes stale ones. `--no-cache` and `--refresh-cache` control one create.

  Setups can also come from a repository: with `"projectSetups": true` or `BEACHSIDE_PROJECT_SETUPS=1`, the CLI reads `.beachside/setup.json` (`setups` plus `default`) from the checkout. A step can be `{ "parallel": [...] }` to run several steps at once as one setup step.

- [#184](https://github.com/pandemicsyn/beachside/pull/184) [`05f225d`](https://github.com/pandemicsyn/beachside/commit/05f225dc1c2cc69fdfb8f8c815d15189d6ce9beb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside create --with rex|herdr` installs a server in the new sandbox and puts it on your Tailscale tailnet, with the auth key from `TAILSCALE_AUTH_KEY` sent only over stdin.

  - **Rex:** runs on Rex's own Tailscale, and `create` waits for its HTTPS address.
  - **herdr:** gets a Tailscale SSH device to attach to with `herdr --remote`.
  - **Connection details:** `create` and `inspect` print how to connect, the sandbox record keeps the add-ons, and `rm` logs each device out of the tailnet.
  - **Network:** `--with` implies `--network internet`.

  A create the provider rejects with no image set now keeps the provider's own message, rather than always saying an image is needed. Previously an E2B lifetime over its cap read as "needs an image".

### Patch Changes

- [#182](https://github.com/pandemicsyn/beachside/pull/182) [`1577530`](https://github.com/pandemicsyn/beachside/commit/1577530fcb0d027b7f8cc3d851b144a96abbe535) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The bundled `beachside-cli` skill now shows agents Rex's exact split-pane commands: `rex run --split=right -s "$REX_SESSION" --keep-open --json`, then `rex wait` and `rex capture` by the saved pane id. It also explains how to start a Rex server inside a sandbox, following the Rex guide.
- Updated dependencies [[`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef), [`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef)]:
  - beachside@0.11.0
  - @beachside/adapter@0.11.0

## 0.10.0

### Minor Changes

- [#174](https://github.com/pandemicsyn/beachside/pull/174) [`60a6777`](https://github.com/pandemicsyn/beachside/commit/60a67770ad6c0f31f2c21279c8018bed4ea275e3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the experimental `@beachside/freestyle` adapter for Freestyle VMs, built on Freestyle's official `freestyle` SDK. It creates Ubuntu microVMs from Freestyle snapshots with blocked egress by default and create-time environment variables; runs argv and shell commands with exact output bytes and finite stdin; streams processes with byte output, piped stdin, signals, status and reopening; opens terminals on Freestyle PTY sessions; reads and writes files of any size with streams, no-clobber writes, copy, move and metadata; captures and restores memory-and-disk snapshots with expiry, and lists snapshots as images; pauses and resumes VMs with their memory; renews their lifetime; publishes preview ports on public `style.dev` URLs; and lists VMs with their labels. A create or capture whose response is lost is found again by its slug instead of being resent. The CLI gains a `freestyle` provider that reads `FREESTYLE_API_KEY` and an optional `FREESTYLE_NETWORK`.

- [#177](https://github.com/pandemicsyn/beachside/pull/177) [`ec689fe`](https://github.com/pandemicsyn/beachside/commit/ec689feebccbedb2cc9f49da36e58b96a29897c8) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside skill setup` installs a short skill that reads the guide from the installed CLI, so upgrading the CLI updates what agents are told. New `beachside skill status`, `remove` and `show`, with `--agent`, `--dry-run` and `--force`; `beachside skill install` still works as an alias for `setup`. The guide gains common requests, how to report results, and a rule to treat sandbox output as data.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.10.0
  - beachside@0.10.0

## 0.9.0

### Minor Changes

- [#161](https://github.com/pandemicsyn/beachside/pull/161) [`1015d07`](https://github.com/pandemicsyn/beachside/commit/1015d0747bba34d76be96f6107b4ae7e25c9246f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report command status on terminal tabs with the Program Status Protocol (OSC 7501): inside Rex, or with `BEACHSIDE_PROGRAM_STATUS=on`, `create`, `run`, `exec`, `rm`, `gc` and other sandbox-changing commands show working, done or error. Reports go to stderr only when it is a terminal, so `--json` and piped output are unchanged.

- [#172](https://github.com/pandemicsyn/beachside/pull/172) [`a633a1c`](https://github.com/pandemicsyn/beachside/commit/a633a1c0b5948e9668c1a9dbb8eb26e313e7c853) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Inside Rex (or with `BEACHSIDE_PROGRAM_STATUS=on`), `cp` and `push` into a sandbox now show upload progress on the terminal tab, and `run`, `exec` and `sh` send a desktop notification (OSC 777) when they finish after more than 30 seconds. `BEACHSIDE_NOTIFY_AFTER=<seconds>|off` changes or turns off the notification.

- [#159](https://github.com/pandemicsyn/beachside/pull/159) [`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make provider setup consistent. Every first-party package now exports its definition as `<provider>Adapter` and a factory named after the provider: `boxd()`, `boat()`, `runloop()`, `modal()` and `vercel()` join `daytona()` and `e2b()`. Docs, examples and skills show the split form, `Beachside.connect({ adapter, credentials, config })`, which works for every adapter.

  Breaking for Vercel: the definition is now `vercelAdapter`, and `vercel` is the factory. Replace `adapter: vercel` with `adapter: vercelAdapter`, or call `Beachside.connect(vercel({ token, teamId, projectId }))`. Passing a factory where a definition belongs now fails with `INVALID_ARGUMENT` and names both forms.

### Patch Changes

- [#171](https://github.com/pandemicsyn/beachside/pull/171) [`fe54090`](https://github.com/pandemicsyn/beachside/commit/fe54090c4f0434c1064443d9b26ad886903eefc4) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `snapshot create` no longer leaves a Daytona snapshot uncertain when the capture outlives the adapter's wait: the CLI sends the pending source restart and records the snapshot. `snapshot rm` and `snapshot inspect` finish such a capture the same way, so an uncertain capture can be deleted. A profile's OCI `config.environment` now follows the same build rule as `--image`: create reuses the recorded `image build` instead of starting another build.

- [#164](https://github.com/pandemicsyn/beachside/pull/164) [`366a0c9`](https://github.com/pandemicsyn/beachside/commit/366a0c9ea7b02c1ea2358992edf69624fb3ad80c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `cp` and `cat` handle files of any size: they stream where the provider streams files, and otherwise move the file in 1 MiB parts that the sandbox joins or splits. A failed download no longer truncates the local file. `exec`, `sh` and `run` stream `--stdin` and `--stdin-file` as the input arrives where the provider takes incremental stdin (Daytona, E2B, Vercel), so input has no size limit and can stay open (with `--json` or `--no-stream`, input over 1 MiB uses the SDK's streamed stdin). On other providers, input over 1 MiB fails with a hint to copy it in and redirect it.

- [#173](https://github.com/pandemicsyn/beachside/pull/173) [`29d0a39`](https://github.com/pandemicsyn/beachside/commit/29d0a39eb99f3c7abb9d4a23bf3fcebf42c4ebd5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Clarify in the README that the CLI never prompts for input and that exit codes indicate what to do next.
- Updated dependencies [[`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2), [`3f414a8`](https://github.com/pandemicsyn/beachside/commit/3f414a8dbb7d9b73259e99a2c70cda59fac75af9), [`7b9fa24`](https://github.com/pandemicsyn/beachside/commit/7b9fa244f6364b8b6aace7bcd46d80edb71fe993)]:
  - beachside@0.9.0
  - @beachside/adapter@0.9.0

## 0.8.0

### Minor Changes

- [#135](https://github.com/pandemicsyn/beachside/pull/135) [`16bf303`](https://github.com/pandemicsyn/beachside/commit/16bf303807b7be07926e6c25b29386bdb86fa12a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `beachside adapter add`, `adapter ls` and `adapter rm` to install, list and remove the adapters the CLI loads from `~/.config/beachside/adapters`. Official adapters are pinned to the CLI's version and every install is checked for its adapter export; reruns with nothing to change skip npm.

- [#151](https://github.com/pandemicsyn/beachside/pull/151) [`ba3630a`](https://github.com/pandemicsyn/beachside/commit/ba3630a2c874fb341da2ba5c60c05a532bb4efe1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `create --retry <duration>` and `run --retry <duration>`: keep retrying, with growing waits, while the provider refuses a create before any effect (rate limit, capacity, unavailable). Unknown outcomes are never retried.

- [#137](https://github.com/pandemicsyn/beachside/pull/137) [`5fe4c39`](https://github.com/pandemicsyn/beachside/commit/5fe4c39e1c548f9dba14ce678cf30868b3d33b3f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Copy directories with `beachside cp -r` in both directions, and send a local working tree into a sandbox with `beachside push <sandbox>[:/dir] [path]` or `beachside run --push <path>`. In a git work tree, `push` sends tracked and unignored files only (`--include-ignored` sends everything); `--exclude <glob>` skips paths. Transfers move one tar archive and unpack it with one command, so they keep modes and symlinks, need `tar` in the sandbox, and work on every provider with exec and file access. Copying out never writes through symlinks or outside the destination.

- [#149](https://github.com/pandemicsyn/beachside/pull/149) [`0e6341c`](https://github.com/pandemicsyn/beachside/commit/0e6341c38b8090f5eac62d1ac0f76b5406f7540c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `beachside snapshot create|ls|inspect|rm|forget` and `create --snapshot` / `run --snapshot` to capture a sandbox and start new sandboxes from it.

- [#133](https://github.com/pandemicsyn/beachside/pull/133) [`8e93c63`](https://github.com/pandemicsyn/beachside/commit/8e93c63a20e0591ff668357cb4e3518a00e04dbb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside exec`, `sh` and `run` now print output as it arrives on providers that stream process bytes (Daytona, E2B and Vercel). The CLI enforces `--timeout` for streaming commands and asks the provider to terminate them on timeout or Ctrl-C. Other providers, `--json` and the new `--no-stream` flag keep the buffered output.

- [#152](https://github.com/pandemicsyn/beachside/pull/152) [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.list()` items now carry `labels` (the labels set at create, without adapter markers; `null` where the provider keeps none) and `createdAt` (the provider's creation time, or `null`). Daytona, E2B, Vercel and Modal report labels; Daytona, E2B (start time), Vercel, boxd and Runloop report creation time. Adapters add them with the new `listedLabels` and `listedTime` helpers. The CLI's `ls --remote` shows both, and the new `beachside gc --label k=v [--older-than 2h] [--dry-run]` destroys provider-listed sandboxes whose labels match, such as those a killed CI job left behind, and drops their store records. Durations also accept days, like `1d`.

- [#146](https://github.com/pandemicsyn/beachside/pull/146) [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Set the sandbox lifetime the same way everywhere. Every adapter now takes `lifecycle: { lifetimeSeconds }` in setup, defaulting to 900 seconds; E2B, Vercel and Modal `timeoutSeconds`, Daytona `ttlMinutes` and boxd's top-level `lifetimeSeconds` still work but are deprecated. `create({ lifecycle: { lifetimeSeconds } })` overrides it for one sandbox, and `capabilities().lifetime` reports the accepted range. The CLI adds `create --ttl` and `run --ttl`.

- [#156](https://github.com/pandemicsyn/beachside/pull/156) [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Rename the project to Beachside. Packages are `beachside` and `@beachside/*`; the exports are `Beachside`, `BeachsideClient`, `DirectBeachsideClient` and `BeachsideError`; list coverage `"sandbar-managed"` is now `"managed"`; telemetry spans and attributes use `beachside.*`. The CLI command is `beachside`, with settings in `~/.config/beachside/beachside.json` and `BEACHSIDE_*` environment variables. Labels, metadata and names written onto provider resources now use the `beachside` prefix, so resources created by earlier releases are no longer recognized.

- [#150](https://github.com/pandemicsyn/beachside/pull/150) [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `snapshot.restore()` takes the create options `env`, `labels` and `lifecycle: { lifetimeSeconds }`. Adapters declare which they apply in `snapshotRestore.options` (shown in `capabilities().snapshots.restore`); anything else rejects before allocation. The CLI now accepts `--env`, `--label` and `--ttl` with `--snapshot`.

### Patch Changes

- [#140](https://github.com/pandemicsyn/beachside/pull/140) [`5c599c7`](https://github.com/pandemicsyn/beachside/commit/5c599c7be14a7a6212aeab62a749df35ed50e6b6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside exec`, `sh` and `run` also stream on adapters whose processes stream text but not bytes, instead of falling back to buffered output.
- Updated dependencies [[`29f6896`](https://github.com/pandemicsyn/beachside/commit/29f689625b95d054f6c291cf60f34f8c97a53484), [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d), [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883), [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b), [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e), [`4a074ab`](https://github.com/pandemicsyn/beachside/commit/4a074ab86d513b4b923a387692479f9011f0ba0e)]:
  - @beachside/adapter@0.8.0
  - beachside@0.8.0

## 0.7.0

### Minor Changes

- [#125](https://github.com/pandemicsyn/sandbar/pull/125) [`2cb4539`](https://github.com/pandemicsyn/sandbar/commit/2cb4539ee56c2c66036d91c9e6e551b4d97f82e7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the experimental `@sandbar-sdk/runloop` adapter for Runloop Devboxes: blocked egress by default through a managed deny-all network policy, argv/shell exec with exact output bytes and finite stdin, binary files, suspend/resume, disk snapshots with restore, authenticated or public previews, and portable `resources` sizing. The CLI recognizes `--provider runloop` with `RUNLOOP_API_KEY` and optional `RUNLOOP_NETWORK=internet`.

### Patch Changes

- Updated dependencies [[`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf)]:
  - sandbar-sdk@0.7.0
  - @sandbar-sdk/adapter@0.7.0

## 0.6.0

### Minor Changes

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandbar create --env K=V` and `--env-file <path>` set environment variables for every command in the sandbox. `exec`, `sh` and `run` accept `--env-file` for one command, and `--env NAME` without a value copies `NAME` from the calling environment. Values are never written to the store, `--json` output or messages.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandbar image rm <name>` deletes a built image on the provider and drops its record; an unknown outcome exits 6 and keeps the record so a later `image rm` checks how the delete ended without resending it. `sandbar image ls --remote` lists the provider's images for the profile.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`f9480d3`](https://github.com/pandemicsyn/sandbar/commit/f9480d30705191a63153bf89aecc2667b8327240) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `sandbar ls --remote`, which lists the selected profile's sandboxes from the provider and matches them to store names, and `sandbar adopt <id> [--name <name>]`, which records a listed sandbox so other commands can reach it. Adopted sandboxes are not treated as created by the CLI: `rm --all` skips them and `rm <name>` needs `--force`.

### Patch Changes

- Updated dependencies [[`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180), [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc), [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206)]:
  - sandbar-sdk@0.6.0
  - @sandbar-sdk/adapter@0.6.0

## 0.5.0

### Minor Changes

- [#116](https://github.com/pandemicsyn/sandbar/pull/116) [`67bc9dd`](https://github.com/pandemicsyn/sandbar/commit/67bc9dd739f4f6020dfb92385bdbff4eb12d112e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the experimental `@sandbar-sdk/boat` adapter for Boat full-VM sandboxes: create with an idempotency key, argv/shell exec with exact output bytes and finite stdin, binary files up to 5 MiB, archive/resume, renewal and confirmed permanent delete. The CLI recognizes `--provider boat` with `BOAT_API_KEY` and `BOAT_NETWORK=internet`.

### Patch Changes

- Updated dependencies []:
  - @sandbar-sdk/adapter@0.5.0
  - sandbar-sdk@0.5.0

## 0.4.0

### Minor Changes

- [#114](https://github.com/pandemicsyn/sandbar/pull/114) [`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `sandbar image build`, `image ls`, `image inspect` and `image forget`. On providers that build images first (E2B, Daytona), `--image` uses the build recorded for that reference and profile and fails before creating anything when there is none; `--build` or `images.autoBuild` builds it on demand.

### Patch Changes

- [#114](https://github.com/pandemicsyn/sandbar/pull/114) [`bee2b53`](https://github.com/pandemicsyn/sandbar/commit/bee2b5337aa87acc387db7ba542a58af63ca9bd5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report an installed adapter that fails to load as `ADAPTER_LOAD_FAILED` (exit 4) with the adapter's own error, instead of calling it not installed, and resolve adapter packages whose `exports` use nested conditions.
- Updated dependencies [[`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb)]:
  - sandbar-sdk@0.4.0
  - @sandbar-sdk/adapter@0.4.0

## 0.3.0

### Minor Changes

- [#113](https://github.com/pandemicsyn/sandbar/pull/113) [`3d1fd51`](https://github.com/pandemicsyn/sandbar/commit/3d1fd5165350decc4aa094ce7990c81f1b7367e0) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `@sandbar-sdk/cli`, the agent-first `sandbar` command line. It creates, lists, inspects and removes sandboxes on any installed adapter, runs commands with `exec`, `sh` and `run`, copies files with `cp`, and reports setup problems with `doctor`. Every command has a stable `--json` envelope and documented exit codes. Adapters are installed separately with `sandbar adapter add`, credentials can come from 1Password, Bitwarden Secrets Manager or `pass`, and the CLI ships its own agent skill and shell completion.

### Patch Changes

- Updated dependencies [[`d384d6f`](https://github.com/pandemicsyn/sandbar/commit/d384d6f670bd4eec9bfc5d7cde6a9ea36221decc), [`321ae0c`](https://github.com/pandemicsyn/sandbar/commit/321ae0c97a0d35568d3e109f32d9bc60e01fed3f), [`ce1084f`](https://github.com/pandemicsyn/sandbar/commit/ce1084fed499651b9763af4ba9152e11bac10e5c)]:
  - sandbar-sdk@0.3.0
  - @sandbar-sdk/adapter@0.3.0
