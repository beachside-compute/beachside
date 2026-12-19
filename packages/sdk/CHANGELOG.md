# beachside

## 0.33.2

### Patch Changes

- [#493](https://github.com/beachside-compute/beachside/pull/493) [`55f44b5`](https://github.com/beachside-compute/beachside/commit/55f44b5681f4ab9bf94774e5be0cdb5df45b9114) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Preserve `reference.receipt` in `observedReference()`, `ObservedSandboxRecord`, and `ObservedSandboxRecordRead` so Cloud-backed sandboxes created through `CloudSync` retain their native creation correlation on reopen, inspect, suspend, resume, and remove.

## 0.33.1

### Patch Changes

- [#479](https://github.com/beachside-compute/beachside/pull/479) [`62d8e09`](https://github.com/beachside-compute/beachside/commit/62d8e09d9eb2768c50239aa365ccd9f9f775d1f0) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Manage Cloud inboxes from agents and CI with scoped organization keys. Apply changes in a single command or use `--dry-run` to preview them. Connect public HTTPS receivers by hostname, IPv4 or IPv6 with custom ports. The SDK now returns the key ID when available from `tokenInfo()`.

## 0.33.0

### Minor Changes

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add portable idle sleep: `create({ lifecycle: { idleSeconds, wakeOnRequest } })` sleeps a sandbox when idle and, where the adapter supports it, wakes it on a request to its preview URL. `lifecycle.lifetimeSeconds: null` creates a sandbox that never expires on adapters that allow it. Adapters declare `supports.idle` and `lifetime.unlimited`; `capabilities().idle` and `inspect().idleStop` report what keeps a sandbox awake and whether a request wakes it.

- [#451](https://github.com/beachside-compute/beachside/pull/451) [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `detach()` on a process rejects with `UNSUPPORTED`, and changes nothing, where the provider would end the process once you disconnect. Adapters report this with `detachProblem`.

### Patch Changes

- Updated dependencies [[`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279), [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45)]:
  - @beachside/adapter@0.29.0

## 0.32.0

### Minor Changes

- [#441](https://github.com/beachside-compute/beachside/pull/441) [`a753601`](https://github.com/beachside-compute/beachside/commit/a753601893e6deae0dd1c5bdcdb05e402016f764) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Support per-call `cloud` sync options (`false` or `{ fields }`) on `sandboxes.create` and `snapshots.restore`, preserve recovery references on unknown create outcomes, export Cloud tracking helpers on `beachside/reporting`, and delegate CLI Cloud sandbox lifecycle writes to the SDK's `CloudSync`.

- [#437](https://github.com/beachside-compute/beachside/pull/437) [`98a0328`](https://github.com/beachside-compute/beachside/commit/98a032885e603d7c16f0d01534beda794c42fafb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Remove the `labels["beachside.name"]` fallback for Beachside Cloud sandbox naming; pass the explicit `name` option on `sandboxes.create()`, `sandboxes.with()`, `fork()`, or `snapshot.restore()`, or omit it to auto-generate `sdk-<rand>`.

### Patch Changes

- [#440](https://github.com/beachside-compute/beachside/pull/440) [`a484156`](https://github.com/beachside-compute/beachside/commit/a4841560726371740ef8f2f48cf1f18f9bd48c56) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Delegate CLI guest OTLP trace environment injection to the SDK (`autoGuestTrace: true`), add `cloud.onTraceToken` and `runSetup({ trace })` to the SDK, and collapse `packages/cli/src/trace.ts` to thin CLI span and policy wiring.

- [#442](https://github.com/beachside-compute/beachside/pull/442) [`d216f89`](https://github.com/beachside-compute/beachside/commit/d216f895c427bfd0ec171e6789cedc7fe306b8cc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix Cloud sandbox sync, cleanup, and tracing edge cases: keep authoritative Cloud state sync working when `state.kind: "cloud"` is paired with `BEACHSIDE_CLOUD_REPORTING=0`, `cloud.reporting: false`, or `--offline` (with tracing and reporting disabled), clean up ephemeral sandboxes and their stale `creating` Cloud rows in `beachside run` and `beachside init --try` on post-create `CLOUD_WRITE_FAILED`, avoid binding cancellable `session.ctx.signal` client-wide on `StateClient` so SIGINT cleanup still reaches Cloud, respect `trace: false` config/profile defaults and `rm --no-trace` for guest trace env injection, and guard Cloud record removals/cache drops on `destroyed` and `created.record.cloudId`.

## 0.31.0

### Minor Changes

- [#434](https://github.com/beachside-compute/beachside/pull/434) [`6e6aead`](https://github.com/beachside-compute/beachside/commit/6e6aead18d59d99ee39729d406c20f446d99ac3a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Signed-in CLIs and SDK processes with a `BEACHSIDE_TOKEN` now report how long each sandbox operation took and how it ended to Beachside Cloud (no commands, file names or output). Turn it off with `BEACHSIDE_CLOUD_OPERATIONS=0` or `cloud.operations: false`.

## 0.30.1

### Patch Changes

- [#431](https://github.com/beachside-compute/beachside/pull/431) [`b732f93`](https://github.com/beachside-compute/beachside/commit/b732f9349de03febd5dad5d52eece0c966fcf68d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix SDK and CLI tracing and Cloud sync edge cases:

  - Ensure `BuiltInTracer.flush()` awaits chained batches started while an earlier batch is in-flight.
  - Allow an explicitly injected `cloud.tracer` to control spans under `BEACHSIDE_TRACES=0` (so `beachside ... --trace` exports SDK child spans under the CLI root span).
  - Retry `/fleet` lookup and fail closed (`UNAVAILABLE`, `effect: "none"`) before mutating a reopened sandbox when an earlier `/fleet` lookup failed transiently, while honoring explicit `cloud: false` opt-out and confirmed external sandboxes.
  - Avoid latching `BuiltInTracer` org-tracing enabled permanently on transient `isOrgTracingEnabled()` failures.
  - Keep `CLOUD_WRITE_FAILED` `error.reference` certified and recoverable via `client.recover()` and `diagnosticContext()`.
  - Reconcile CAS `PUT` (`If-Match`) `CONFLICT` responses after a retry when the prior attempt already committed the intended record.
  - Short-circuit CLI tracing off under `--offline` and report `off (offline)`.

## 0.30.0

### Minor Changes

- [#428](https://github.com/beachside-compute/beachside/pull/428) [`9279006`](https://github.com/beachside-compute/beachside/commit/92790064738ff310bca02c675091c9019dd94e11) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make Beachside Cloud sandbox state authoritative across the SDK and CLI and unify the sandbox key model:

  - Delete `CloudSync`'s in-memory pending queue, `resend()`, `pendingUpdates()`, `onPending`, and `CloudPendingEvent`.
  - Pre-check Beachside Cloud before `destroy()`, `suspend()`, and `resume()` so unreachable or refusing Cloud fails with `effect: "none"` before touching the provider.
  - Throw `BeachsideError` with `code: "CLOUD_WRITE_FAILED"`, `effect: "applied"`, `retryable: false`, and `reference` (carrying the provider sandbox reference) when a post-provider Cloud write fails.
  - Expose versioned CAS `StateClient.updateRecord()` on `beachside/reporting` and wire SDK lifecycle updates and CLI `CloudStateStore.update()` through `If-Match`.
  - Drop the 26-char client `sbx_…` ID from SDK and Cloud payloads (keeping `newSandboxId()` strictly for local `FsStateStore`), key Cloud sandbox rows by org-unique `name`, and support caller-chosen `name` on SDK `sandboxes.create({ name })`, `fork({ name })`, and `snapshot.restore({ name })`.

- [#423](https://github.com/beachside-compute/beachside/pull/423) [`61605ef`](https://github.com/beachside-compute/beachside/commit/61605ef77b9b364c5eb0d5163134fb99adf19ccb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - - `beachside`: add own `readonly retryable: boolean` property to `BeachsideError`, derived from `effect === "none"`, `outcome?.status !== "partial"`, and transient codes (`UNAVAILABLE`, `RATE_LIMIT`, `TIMEOUT`, `CAPACITY`).
  - `@beachside/cli`: delegate `BeachsideError` retryability in `describeError()` to `cause.retryable` (so pre-effect `TIMEOUT` failures now report `retryable: true` and exit 7) and update exit code 7 documentation.

- [#424](https://github.com/beachside-compute/beachside/pull/424) [`a53152b`](https://github.com/beachside-compute/beachside/commit/a53152b8d11903424aede4fef88fa1f2c7dbd7f8) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make SDK and CLI Beachside Cloud read paths forward-compatible with unknown fields and future roles while keeping outgoing write validation strict:

  - `beachside`: add tolerant `ObservedSandboxRecordRead` for `StateClient.get` and CLI projection, strip unknown fields cleanly in `observedReference` and `sandboxUsage`, and accept future workflow roles in `GitHubOidcTokenProvider`.
  - `@beachside/cli`: make persisted state record schemas (`SandboxRecord`, `ImageRecord`, `SnapshotRecord`, `SetupRecord`, `AddonRecord`, and nested metadata) and `OrgConfigBundle` read parsing tolerant of unknown fields from newer Cloud or CLI versions, accept future org roles in `/api/me`, and keep strict org-config push validation.

- [#426](https://github.com/beachside-compute/beachside/pull/426) [`bdb2579`](https://github.com/beachside-compute/beachside/commit/bdb2579553f39bbfa486cae76cc3b444eac0321a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Unify SDK and CLI tracing, trace policy, and Beachside Cloud client injection:

  - `beachside`: decouple Cloud state sync from Cloud tracing via `cloud.sync` (default `true`), allow callers to inject a resolved `StateClient` (`cloud.client`), a process-level `BuiltInTracer` (`cloud.tracer`), pre-resolved org trace defaults (`cloud.orgTraceDefault`), known sandbox metadata (`cloud.knownSandboxes` and `sandboxes.get(ref, { cloud })`), and `cloud.autoGuestTrace`; read top-level `trace` in `beachside.json` during CLI session fallback.
  - `beachside/reporting`: export the single authoritative trace-policy/env/status module (`resolveTracePolicy`, `disableTraceEnv`, `applyGuestTraceEnv`, `formatTraceStatus`, `formatTraceUrl`, `parseTraceEnvValue`, `cloudReportingDisabledReason`) and `BuiltInTracer` (`runSpan`, `stampSandboxId`, `setToken`, `requireParentSpan`), replacing the hidden `AsyncLocalStorage` root-span side-channel helpers.
  - `@beachside/cli`: replace the parallel CLI tracing engine and `AsyncLocalStorage` side channel with thin session wiring over `beachside/reporting`, injecting the CLI's resolved `StateClient`, process-level `BuiltInTracer`, and known sandbox `cloudId`s into `Beachside.connect()` and `sandboxes.get()` while passing explicit `cloud: false` when local filesystem state is active.

### Patch Changes

- [#429](https://github.com/beachside-compute/beachside/pull/429) [`0f91db7`](https://github.com/beachside-compute/beachside/commit/0f91db726d727dcc3b7f9c9f0dedc486b19a6c42) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Fix injected tracer opt-out checks (`cloud.trace: false`, `BEACHSIDE_TRACES=0`, `BEACHSIDE_CLOUD_REPORTING=0`), isolate per-trace tokens and `defaultSandboxId` across sequential and concurrent `BuiltInTracer.runSpan` calls, map permanent Cloud registration refusals to non-retryable `BeachsideError` codes, and pass `cloud: false` when `beachside adopt` reopens a sandbox.

- [#422](https://github.com/beachside-compute/beachside/pull/422) [`384f614`](https://github.com/beachside-compute/beachside/commit/384f61460de773b8d87bbb2cd7d8f32230e2fe8f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Skip trace token resolution in `snapshot.restore()` when the adapter does not support restore-time environment variables, avoiding unused token mints and misleading restricted-network warnings while preserving the restore-env skip warning for explicit `trace: true`.

## 0.29.0

### Minor Changes

- [#418](https://github.com/beachside-compute/beachside/pull/418) [`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Release the SDK, adapter, and CLI tracing and Cloud reporting updates together:

  - `@beachside/adapter`: preserve adapter setup `lifecycle.lifetimeSeconds` and network allowlist metadata on bound adapters for trace TTL and restricted-network checks.
  - `beachside`: default-on Cloud tracing when signed in, `client.flush()`, `cloud.trace`, `traceId` on `SandboxHandle` and `diagnosticContext()`, local `beachside login` session fallback, explicit GitHub Actions OIDC opt-in, sandbox-wide `OTEL_RESOURCE_ATTRIBUTES`, and `beachside/reporting` trace helpers.
  - `@beachside/cli`: bump `beachside` dependency to include the new `beachside/reporting` tracing exports alongside the CLI tracing reliability and DX improvements.

### Patch Changes

- Updated dependencies [[`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7)]:
  - @beachside/adapter@0.28.1

## 0.28.1

### Patch Changes

- [#391](https://github.com/beachside-compute/beachside/pull/391) [`924e89e`](https://github.com/beachside-compute/beachside/commit/924e89e2a73fbd0709636a56e052933901fcfcd2) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Keep public constructor and function names when the published bundle splits shared code into a chunk. A renamed export such as `StateClientError` still reports its public name. `WaitAbortedError` instances still use the name `AbortError`.

## 0.28.0

### Minor Changes

- [#373](https://github.com/beachside-compute/beachside/pull/373) [`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Secrets for sandboxes. Wrap a create `env` value in `secret()` and Beachside never prints it, saves it in a recovery reference or puts it in an error message.

  - **Plain:** `secret(value)` gives the sandbox the real value, for Tailscale, SSH, signing or decryption keys. It works wherever create `env` does, and on snapshot restores.
  - **Provider-brokered:** `secret(value, { for: "anthropic" })` or `{ hosts: [...] }` keeps the value out of the sandbox: the sandbox sees a placeholder and the provider's egress proxy adds the value to HTTPS requests for those hosts. Adapters that cannot broker refuse before creating anything, never falling back to plain env. The type requires `for` or `hosts`. Presets: `anthropic`, `openai`, `github`, `github-api` and `npm`.
  - **Capabilities:** `capabilities().secrets.brokered` reports how a connection brokers, or `null`.
  - **Adapter authors:** `supports.secrets` declares brokered delivery (`header` or `placeholder`), Basic auth, wildcard hosts and a limit; `CreateInput.secrets` carries the bindings. Helpers: `secretHeadersByHost`, `envWithSecretPlaceholders`, `redactSecrets`.

### Patch Changes

- Updated dependencies [[`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab)]:
  - @beachside/adapter@0.28.0

## 0.27.0

### Patch Changes

- [#331](https://github.com/beachside-compute/beachside/pull/331) [`cdc07f4`](https://github.com/beachside-compute/beachside/commit/cdc07f422c9e7e9baf08e5873110981e9958c76c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Remove the `@beachside/runloop` adapter package and CLI/documentation references now that Runloop has wound down.

- [#329](https://github.com/beachside-compute/beachside/pull/329) [`0cd413d`](https://github.com/beachside-compute/beachside/commit/0cd413d964ab0579807a7895fa7824d0772dfd11) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the `@beachside/render` adapter for Render Sandboxes (lifecycle, binary exec with finite stdin, durable processes, atomic files and streaming directories, blocked egress and HTTPS host allowlists, public previews, memory-preserving suspend/resume, filesystem/runtime snapshots, and OCI image imports).
- Updated dependencies []:
  - @beachside/adapter@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.26.0

## 0.25.0

### Minor Changes

- [#316](https://github.com/beachside-compute/beachside/pull/316) [`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report each sandbox's size and region to Beachside Cloud for cost estimates. The CLI and the SDK's cloud sync send optional `resources` (`{ vcpus, memoryMiB }`, observed through `SandboxInfo.resources` when the adapter reads it, else as requested) and `region` (the provider's own label) when they confirm a create. New `beachside suspend` and `beachside resume` commands use the provider's native suspension and record the sandbox as `suspended` while it sleeps; the SDK reports a confirmed `suspend()` and `resume()` on sandboxes it created the same way. Bound adapters expose the `resources` and `region` their config asks for, so the SDK can fall back to them. `fleetStatus("suspended")` is `"sleeping"`, as in the fleet. Needs a Beachside Cloud that accepts these fields.

### Patch Changes

- Updated dependencies [[`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849)]:
  - @beachside/adapter@0.25.0

## 0.24.0

### Minor Changes

- [#315](https://github.com/beachside-compute/beachside/pull/315) [`56fafa1`](https://github.com/beachside-compute/beachside/commit/56fafa1dfb67f4fb64beab67da4d7c4aa3ad5bfe) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Support GitHub Actions OIDC authentication with Beachside Cloud without storing `BEACHSIDE_TOKEN`. Trusted workflows with `permissions: { id-token: write }` automatically exchange their GitHub OIDC token for a short-lived `bsw_` workflow token (auto-refreshed before expiry) for SDK Cloud sync, CLI org-wide Cloud state, and hosted credential broker grants, while untrusted workflows in implicit auto-detect mode fall back cleanly to local-only mode.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.24.0

## 0.23.0

### Minor Changes

- [#305](https://github.com/beachside-compute/beachside/pull/305) [`40c3811`](https://github.com/beachside-compute/beachside/commit/40c3811b39cde0f432e496d61c29ac374ff1a8f5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Beachside Cloud sync registers each sandbox before the provider sees it. Signed in with an org, `beachside create` and `run` register first and fail with one line, before anything is created, when Beachside Cloud cannot be reached or refuses; they confirm the sandbox as running (or failed) afterwards. `rm` destroys at the provider first and then deletes the record. Every call goes through one retry policy (3 attempts, 4 s each, 15 s overall; only connection failures, timeouts, 429 and 5xx are retried), printing one line per retry. An update that cannot be delivered is kept as pending on disk, per org, with a warning that names what is out of step; `create`, `rm`, `ls` and `whoami` resend it, and the new `beachside sync [name]` resends it now. `ls` marks pending sandboxes, and `beachside archive <name|sbx_id>` archives a fleet row without touching the provider.

  In the SDK, `Beachside.connect` turns on the same register-first create, fork and restore, confirm, and delete-after-destroy when an org API token is set (`BEACHSIDE_TOKEN` or `cloud.token`), with `cloud: { retries, timeoutMs, onRetry, onPending }`; `cloud: false` or `BEACHSIDE_CLOUD_REPORTING=0` turns it off. `beachside/reporting` gains the retry policy, the `failed` status and the fleet, seen, archive and token calls, and drops the fire-and-forget `SandboxReporter`, which nothing outside the CLI used. `StateClient` takes `retry` in place of `timeoutMs`, and `findOrg` as an alternative to `org`.

### Patch Changes

- [#304](https://github.com/beachside-compute/beachside/pull/304) [`00f75c1`](https://github.com/beachside-compute/beachside/commit/00f75c1d24e20492d252cd4036c3eb6bcfce51e1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Signed in to Beachside Cloud, the CLI reports the sandboxes it creates and removes to the current org's fleet: name, status, provider, labels, image and the provider's reference, never keys or commands. Turn them off with `cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`. The reporting client and its HTTP contract are in `beachside/reporting`.
- Updated dependencies []:
  - @beachside/adapter@0.23.0

## 0.22.1

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.22.1

## 0.22.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.22.0

## 0.21.1

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.21.1

## 0.21.0

### Minor Changes

- [#267](https://github.com/beachside-compute/beachside/pull/267) [`9fa2cea`](https://github.com/beachside-compute/beachside/commit/9fa2cea1f94d85f4e5b065245343fe4e726e7867) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Record OpenTelemetry metrics for SDK calls: `beachside.operation.duration`, `beachside.phase.duration`, `beachside.operation.active` and `beachside.file.bytes`. Metrics use the application's meter provider and are controlled separately from tracing with the new `metrics` connect option. Telemetry now reports every first-party adapter (boxd, Freestyle, Archil, Upstash Box and the rest) by its own provider label instead of `custom`, and phase spans report `beachside.phase` as `prepare`, `submit`, `wait` or `observe`. Sandbox suspend, resume, renew, snapshot, fork and get, snapshot, volume and image management, and operation continue now have public spans.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.21.0

## 0.20.0

### Minor Changes

- [#265](https://github.com/beachside-compute/beachside/pull/265) [`51a205f`](https://github.com/beachside-compute/beachside/commit/51a205ff29ba544859a9ce1268afdd3ab301d9a5) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Credential broker grants are easier to use and last longer.

  - SDK: pass a grant with `grant:` on `sandboxes.create()` and `sandboxes.with()` (`credentials:` still works and is deprecated). `box.grant()` reports the grant's integrations, variables and expiry, and `box.renewGrant({ ttlSeconds })` extends it up to 7 days. Refused grants say how to fix them.
  - CLI: `beachside broker add|ls|use|rm` connects the CLI to a broker, and `beachside broker status|integration|issuer|grant ...` manages it. `beachside create --grant <integration>` puts a grant in the sandbox's environment, so every later command and server sees it; `inspect` shows it, `beachside broker grant renew <sandbox>` extends it, and `rm` revokes it.

- [#246](https://github.com/beachside-compute/beachside/pull/246) [`9aa873a`](https://github.com/beachside-compute/beachside/commit/9aa873a44e1ae2e6c7e1765b7dc86ff9a9e2e563) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add opt-in sandbox credentials for SDK-started commands, processes, terminals, and setup. Beachside can acquire a short-lived grant from the separately maintained credential broker and attempts revocation during sandbox cleanup.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.20.0

## 0.19.0

### Minor Changes

- [#257](https://github.com/beachside-compute/beachside/pull/257) [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add provider-native SSH targets. `client.capabilities().ssh` reports whether the adapter returns them, without contacting the provider, and `box.sshTarget({ publicKey? })` resolves host, port, username, authentication, host keys, TLS proxy and expiry for a running sandbox. boxd, Daytona, Upstash Box, Freestyle, exe.dev, Boat and Runloop implement it; adapters without the hook report `unsupported`.

### Patch Changes

- [#254](https://github.com/beachside-compute/beachside/pull/254) [`27307c6`](https://github.com/beachside-compute/beachside/commit/27307c618714fa6103901f8f31136faee3ffa3ff) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `Beachside.connect` no longer needs `config: {}` when every field of the adapter's config is optional (E2B, Freestyle and others); a left-out `config` is validated as `{}`. Adapters with a required config field still require `config` at compile time, and a missing field is named in the error (`Invalid configuration: target`) instead of a bare `Invalid configuration`.

- [#254](https://github.com/beachside-compute/beachside/pull/254) [`519d61a`](https://github.com/beachside-compute/beachside/commit/519d61ae9a27be2b0fdc148fdaf63c00b2f9a682) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - READMEs: E2B, Freestyle and Archil no longer describe an API-key fingerprint in scope (removed in 0.18.0), and the SDK reopen example shows the fresh `Beachside.connect` call.
- Updated dependencies [[`27307c6`](https://github.com/beachside-compute/beachside/commit/27307c618714fa6103901f8f31136faee3ffa3ff), [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62)]:
  - @beachside/adapter@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [[`720d4f7`](https://github.com/beachside-compute/beachside/commit/720d4f73b6a8108ac4621407fe5076393fd9b535)]:
  - @beachside/adapter@0.18.0

## 0.17.1

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.17.1

## 0.17.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.17.0

## 0.16.1

### Patch Changes

- [#236](https://github.com/beachside-compute/beachside/pull/236) [`eb6a6ac`](https://github.com/beachside-compute/beachside/commit/eb6a6acf64a24a3e9a0d8a820f76926c801a03ea) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Point package repository and issue links at github.com/beachside-compute/beachside, so npm trusted publishing and provenance accept releases from the moved repository.
- Updated dependencies []:
  - @beachside/adapter@0.16.1

## 0.16.0

### Patch Changes

- Updated dependencies [[`4f6ad78`](https://github.com/beachside-compute/beachside/commit/4f6ad7836c2f10c3cbcf7c02adbb7428052e2702)]:
  - @beachside/adapter@0.16.0

## 0.15.0

### Minor Changes

- [#212](https://github.com/pandemicsyn/beachside/pull/212) [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Sandboxes now reach the internet unless you ask otherwise. boxd, E2B, Vercel, Modal, Runloop, Freestyle and Archil default to `network: "internet"` instead of `blocked`; set `network: "blocked"` or an allowlist to restrict egress. Daytona keeps its tier-managed `daytona-default`. Boat and exe.dev no longer require `network: "internet"` in setup, and the CLI no longer needs `BOAT_NETWORK` or `EXE_NETWORK`; `BOXD_NETWORK`, `RUNLOOP_NETWORK`, `FREESTYLE_NETWORK` and `ARCHIL_NETWORK` stay optional, for `blocked` or (Archil Free plan) `archil-managed`. An adapter that declares no `defaultNetworkPolicy` now defaults to `internet`, or to its only policy when `supports.network` lists one. Connections that relied on the old blocked default and reopen sandboxes created that way should set `network: "blocked"` explicitly.

### Patch Changes

- Updated dependencies [[`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9), [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6)]:
  - @beachside/adapter@0.15.0

## 0.14.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.14.0

## 0.13.0

### Minor Changes

- [#194](https://github.com/pandemicsyn/beachside/pull/194) [`f95dce3`](https://github.com/pandemicsyn/beachside/commit/f95dce3c58353ed8ea14b23c5205f1619e4e374b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Egress allowlists: set `network: { allow: ["registry.npmjs.org", "*.github.com", "10.0.0.0/8"] }` in adapter setup to let sandboxes reach only those hosts and IPv4 ranges. Supported on E2B, Vercel, Modal, Runloop, Archil (paid plans), Daytona (Tier 3+; hosts or ranges, not both) and Freestyle (IPv4 ranges only); where the provider reports the list back, the adapter checks it recorded exactly that list. Modal also gains `network: "internet"`; it previously always blocked egress.

- [#196](https://github.com/pandemicsyn/beachside/pull/196) [`9e3ab39`](https://github.com/pandemicsyn/beachside/commit/9e3ab396c38a718c9f26693073d6b6c93ad80972) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Previews on more providers. Daytona's `preview: { access: "public" }` now returns an expiring signed URL for one port (`preview.expiresInSeconds`, default 1 hour) instead of rejecting, and previews gain an optional `expiresAt`. Modal gets `box.preview(port)`: protected by default through a connect token sent as a bearer header, or public tunnels for `preview.ports` declared at create (public tunnels need `network: "internet"` or an allowlist, because Modal refuses open ports on a blocked network). Boat gets public previews through its host-port API.

- [#198](https://github.com/pandemicsyn/beachside/pull/198) [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `box.fork()`, `box.submitFork()` and `box.checkFork()`. A fork copies a running sandbox with the provider's native fork; adapters without one reject with `UNSUPPORTED`, and Beachside never emulates a fork with a snapshot and restore. `capabilities().fork` reports what a fork keeps, how the source is interrupted, whether processes resume and whether the fork's lifecycle is independent. boxd, E2B and Archil fork natively with memory and running processes. Adapters declare a fork with the new `sandboxFork` session hook; uncertain forks recover through operation kind `sandbox_fork`.

### Patch Changes

- Updated dependencies [[`f95dce3`](https://github.com/pandemicsyn/beachside/commit/f95dce3c58353ed8ea14b23c5205f1619e4e374b), [`9e3ab39`](https://github.com/pandemicsyn/beachside/commit/9e3ab396c38a718c9f26693073d6b6c93ad80972), [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383)]:
  - @beachside/adapter@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.12.0

## 0.11.0

### Minor Changes

- [#187](https://github.com/pandemicsyn/beachside/pull/187) [`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Sandboxes can now be set up as they start. `sandboxes.create()`, `sandboxes.with()` and `snapshot.restore()` take `setup` (steps that run once per sandbox: shell lines, argv arrays, inline scripts or `Setup.file()` scripts) and `startup` (steps that run whenever the sandbox comes up without its processes, including after a fresh `resume()`). `Setup.define()` makes named setups that compose. Beachside runs the steps over `exec` on every provider, streams their output through `onSetupOutput`, records progress in the sandbox so a restored snapshot skips setup it already holds, and throws `SetupFailedError` naming the failed step. A sandbox whose setup fails is destroyed unless `onSetupFailure: "keep"`. `box.runSetup()` runs setup on an existing sandbox.

- [#187](https://github.com/pandemicsyn/beachside/pull/187) [`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Snapshots can carry labels. `snapshot({ labels })` sets them at capture where the adapter keeps them, and `snapshots.list({ labels })` keeps only matching snapshots.

  - **Adapters:** an adapter opts in with `snapshotCapture.labels: true`, and listed `SnapshotInfo` reports `labels`. Elsewhere a labelled capture is rejected before anything is captured.
  - **Capability:** `capabilities().snapshots.capture.value.labels` says whether labels are kept.
  - **Runloop:** labels are stored as snapshot metadata, next to the adapter's own `beachside_` keys, which stay reserved.
  - **Setup:** `box.runSetup()` takes `env` for every step, kept out of the digest, and `runStartup: false`, which records startup steps without running them so a snapshot can be taken in between.

  `Setup.parallel([...steps])` runs setup steps at the same time as one step; its steps' events and output carry `step.group`.

### Patch Changes

- Updated dependencies [[`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef)]:
  - @beachside/adapter@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.10.0

## 0.9.0

### Minor Changes

- [#159](https://github.com/pandemicsyn/beachside/pull/159) [`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make provider setup consistent. Every first-party package now exports its definition as `<provider>Adapter` and a factory named after the provider: `boxd()`, `boat()`, `runloop()`, `modal()` and `vercel()` join `daytona()` and `e2b()`. Docs, examples and skills show the split form, `Beachside.connect({ adapter, credentials, config })`, which works for every adapter.

  Breaking for Vercel: the definition is now `vercelAdapter`, and `vercel` is the factory. Replace `adapter: vercel` with `adapter: vercelAdapter`, or call `Beachside.connect(vercel({ token, teamId, projectId }))`. Passing a factory where a definition belongs now fails with `INVALID_ARGUMENT` and names both forms.

- [#164](https://github.com/pandemicsyn/beachside/pull/164) [`7b9fa24`](https://github.com/pandemicsyn/beachside/commit/7b9fa244f6364b8b6aace7bcd46d80edb71fe993) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Buffered `readFile`/`writeFile` (and the text variants) have no default size limit: files larger than the adapter's buffered limit move through its file streams underneath. `maxBytes` stays as an optional guard and the 16 MiB ceiling is gone. Adapters without file streams keep their own limit, and the error names it. `capabilities().maxFileBytes` now reports the adapter's buffered limit. `exec` `stdin` also accepts an `AsyncIterable<Uint8Array>` or `ReadableStream<Uint8Array>`, and byte or text input over 1 MiB. These are streamed to the command as it runs on adapters with incremental process stdin (Daytona, E2B, Vercel), with `deadlineSeconds` enforced locally.

### Patch Changes

- [#167](https://github.com/pandemicsyn/beachside/pull/167) [`3f414a8`](https://github.com/pandemicsyn/beachside/commit/3f414a8dbb7d9b73259e99a2c70cda59fac75af9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - E2B streamed writes, and buffered writes over 1 MiB, work in sticky directories such as `/tmp` again; they used to fail there with "stream completion could not be confirmed". When a streamed E2B write fails, the error now names the step that failed and keeps the provider's original error as its `cause`.
- Updated dependencies [[`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2)]:
  - @beachside/adapter@0.9.0

## 0.8.0

### Minor Changes

- [#152](https://github.com/pandemicsyn/beachside/pull/152) [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.list()` items now carry `labels` (the labels set at create, without adapter markers; `null` where the provider keeps none) and `createdAt` (the provider's creation time, or `null`). Daytona, E2B, Vercel and Modal report labels; Daytona, E2B (start time), Vercel, boxd and Runloop report creation time. Adapters add them with the new `listedLabels` and `listedTime` helpers. The CLI's `ls --remote` shows both, and the new `beachside gc --label k=v [--older-than 2h] [--dry-run]` destroys provider-listed sandboxes whose labels match, such as those a killed CI job left behind, and drops their store records. Durations also accept days, like `1d`.

- [#146](https://github.com/pandemicsyn/beachside/pull/146) [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Set the sandbox lifetime the same way everywhere. Every adapter now takes `lifecycle: { lifetimeSeconds }` in setup, defaulting to 900 seconds; E2B, Vercel and Modal `timeoutSeconds`, Daytona `ttlMinutes` and boxd's top-level `lifetimeSeconds` still work but are deprecated. `create({ lifecycle: { lifetimeSeconds } })` overrides it for one sandbox, and `capabilities().lifetime` reports the accepted range. The CLI adds `create --ttl` and `run --ttl`.

- [#156](https://github.com/pandemicsyn/beachside/pull/156) [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Rename the project to Beachside. Packages are `beachside` and `@beachside/*`; the exports are `Beachside`, `BeachsideClient`, `DirectBeachsideClient` and `BeachsideError`; list coverage `"sandbar-managed"` is now `"managed"`; telemetry spans and attributes use `beachside.*`. The CLI command is `beachside`, with settings in `~/.config/beachside/beachside.json` and `BEACHSIDE_*` environment variables. Labels, metadata and names written onto provider resources now use the `beachside` prefix, so resources created by earlier releases are no longer recognized.

- [#150](https://github.com/pandemicsyn/beachside/pull/150) [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `snapshot.restore()` takes the create options `env`, `labels` and `lifecycle: { lifetimeSeconds }`. Adapters declare which they apply in `snapshotRestore.options` (shown in `capabilities().snapshots.restore`); anything else rejects before allocation. The CLI now accepts `--env`, `--label` and `--ttl` with `--snapshot`.

- [#136](https://github.com/pandemicsyn/beachside/pull/136) [`4a074ab`](https://github.com/pandemicsyn/beachside/commit/4a074ab86d513b4b923a387692479f9011f0ba0e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `Preserve` constants (`Preserve.FILESYSTEM`, `Preserve.FILESYSTEM_AND_MEMORY`) for choosing what snapshots and suspension keep. E2B accepts `snapshots: { preserve }` for filesystem-only captures, and `lifecycle.suspension.preserve` is now an exact choice: `Preserve.FILESYSTEM` pauses without memory, and resumes from disk only, so `resume()` reports fresh execution. Previously a filesystem setting on E2B still kept memory. E2B snapshots listed without Beachside history now report unknown preservation instead of assuming memory. `snapshots.list()`, `volumes.list()` and `images.list()` now default to a page of 50 when called without a `limit`.

### Patch Changes

- Updated dependencies [[`29f6896`](https://github.com/pandemicsyn/beachside/commit/29f689625b95d054f6c291cf60f34f8c97a53484), [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d), [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883), [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b), [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e), [`4a074ab`](https://github.com/pandemicsyn/beachside/commit/4a074ab86d513b4b923a387692479f9011f0ba0e)]:
  - @beachside/adapter@0.8.0

## 0.7.0

### Minor Changes

- [#122](https://github.com/pandemicsyn/sandbar/pull/122) [`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the portable `resources: { vcpus, memoryMiB }` adapter setting, given as minimums, and `inspect().resources`, which reports the size a sandbox actually has or `unknown`. Adapter authors get `ResourceMinimums`, `SandboxResources` and `smallestSize()`, which picks the smallest native size that meets the minimums and otherwise throws `UNSUPPORTED` naming the largest size. `SandboxInfo.resources` is optional for adapters; the SDK always fills it in.

### Patch Changes

- Updated dependencies [[`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf)]:
  - @sandbar-sdk/adapter@0.7.0

## 0.6.0

### Minor Changes

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.create({ env })` sets environment variables for every command, process and terminal in the sandbox, including after reopening; a per-call `env` overrides a name. Daytona, E2B and Vercel map it to their native create-time environment. Adapters opt in with `supports.createEnv`, reported as `capabilities().createEnv`; elsewhere (boxd) `create({ env })` rejects with `UnsupportedFeatureError` before allocating anything. Values are never saved in recovery references or tokens, and never appear in telemetry or error messages.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `client.images.get()`, `client.images.list()` and image handles with `inspect()`, `delete()` and `submitDelete()`. `images.build()` results now include `reference`, an image resource reference whose ownership is `verified-created` only when the adapter proved the build created it. Adapters opt in with the `imageInspect`, `imageList`/`imageListCoverage` and `imageDelete` hooks, and `capabilities().imageManagement` reports what a connection supports; a missing hook rejects with `UNSUPPORTED`. Image deletion follows the snapshot deletion rules: scope checks, no deletion of borrowed images as a side effect, `OUTCOME_UNKNOWN` on an unconfirmed result and no replay.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `sandboxes.list({ cursor?, limit? })`: a bounded page of sandboxes with `id`, `state` and a `reference` that `sandboxes.get()` reopens, plus `coverage` (`provider-scope` or `sandbar-managed`), matching `snapshots.list()` and `volumes.list()`. Adapters implement the optional `sandboxList` hook and return `reference: null` when native evidence cannot verify identity; listed references never claim ownership, generation or creation receipts the provider does not show. Daytona and E2B list Sandbar-created sandboxes with `verified-created` references; boxd and Vercel list with `unknown` ownership. `operations.inventory()` is unchanged and is derived from `sandboxList` when an adapter only implements the new hook.

### Patch Changes

- Updated dependencies [[`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180), [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc), [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206)]:
  - @sandbar-sdk/adapter@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies []:
  - @sandbar-sdk/adapter@0.5.0

## 0.4.0

### Minor Changes

- [#114](https://github.com/pandemicsyn/sandbar/pull/114) [`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `capabilities()` reports `imageBuild`: whether `images.build()` can turn an OCI image into a prepared image on this connection.

### Patch Changes

- Updated dependencies [[`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb)]:
  - @sandbar-sdk/adapter@0.4.0

## 0.3.0

### Minor Changes

- [#109](https://github.com/pandemicsyn/sandbar/pull/109) [`321ae0c`](https://github.com/pandemicsyn/sandbar/commit/321ae0c97a0d35568d3e109f32d9bc60e01fed3f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use the same network names on every adapter. Configure `network: "blocked" | "internet"` in adapter setup and, where needed, `create({ network })` or `restore({ network })`. Vercel accepts `blocked` and `internet` in place of `vercel-deny-all` and `vercel-allow-all`. Daytona adds `internet`, which requires an organization without limited sandbox egress and never falls back to the tier-dependent `daytona-default`. The `networkPolicy` option and Vercel's native names keep working and are deprecated. Adapters can declare `networkPolicyAliases` so the SDK resolves deprecated names before support checks.

### Patch Changes

- [#109](https://github.com/pandemicsyn/sandbar/pull/109) [`d384d6f`](https://github.com/pandemicsyn/sandbar/commit/d384d6f670bd4eec9bfc5d7cde6a9ea36221decc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Streamed process text counts UTF-8 bytes without allocating per character, so large outputs no longer stall on CPU and garbage collection.
- Updated dependencies [[`321ae0c`](https://github.com/pandemicsyn/sandbar/commit/321ae0c97a0d35568d3e109f32d9bc60e01fed3f), [`ce1084f`](https://github.com/pandemicsyn/sandbar/commit/ce1084fed499651b9763af4ba9152e11bac10e5c)]:
  - @sandbar-sdk/adapter@0.3.0

## 0.2.0

### Patch Changes

- [#102](https://github.com/pandemicsyn/sandbar/pull/102) [`fb9cdd0`](https://github.com/pandemicsyn/sandbar/commit/fb9cdd04da58ce036812aa00239e9964a4161e9d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add byte-exact finite stdin, Python-backed filesystem metadata and safe mutations, no-clobber writes and bounded-memory file streams. Add explicit public previews over pinned routes and native size selection. Preserve the existing live baseline separately from new offline coverage.

  Preserve staging paths and confirmed byte counts when file stream producers fail, without changing SDK error codes.

- Updated dependencies []:
  - @sandbar-sdk/adapter@0.2.0

## 0.1.0

### Minor Changes

- [#89](https://github.com/pandemicsyn/sandbar/pull/89) [`3906f76`](https://github.com/pandemicsyn/sandbar/commit/3906f76c6bb7457de304e98080671b45d806f9ca) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add canonical ConnectOptions and CloseOptions with setup cancellation and bounded local waits. Compatibility change: connect defaults to 30 seconds and each close wait defaults to 5 seconds. An abandoned setup releases local resources, including late registrations, without deleting remote resources. Close starts cleanup once; later calls can wait on the same attempt after a timeout or abort. Adapter host cleanup diagnostics cannot replace initiating failures.

- [#82](https://github.com/pandemicsyn/sandbar/pull/82) [`65634f9`](https://github.com/pandemicsyn/sandbar/commit/65634f9c53f37bc2b323fce407e82f19b4b94515) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Allow explicitly configured adapter default network policies, truthful block-backed volume metadata and preserved-connection suspend/resume results. Preserve acknowledged create identities as normal sandbox references with separate expiry/readiness facts through partial setup and reference-save failures. Add the experimental external boxd implementation and offline/packed qualification without changing built-in defaults or claiming live support.

- [#58](https://github.com/pandemicsyn/sandbar/pull/58) [`790c4c2`](https://github.com/pandemicsyn/sandbar/commit/790c4c27fc17f7c2b61c74d573f53978a3b0a033) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Allow omitted and labels-only creation inputs using adapter defaults. E2B reuses its configured template (including base); Daytona accepts an explicit setup environment. Per-call environments retain precedence, validation and scope checks before required native create dispatch.

- [#91](https://github.com/pandemicsyn/sandbar/pull/91) [`4b16710`](https://github.com/pandemicsyn/sandbar/commit/4b167102b9f83381685608574bd9f371fe381f5c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Present canonical consumer names in connection and resource return declarations, add SnapshotHandle and VolumeHandle, and preserve existing structural annotations, runtime classes and advanced recovery APIs through staged type aliases.

- [#86](https://github.com/pandemicsyn/sandbar/pull/86) [`0ef5e0f`](https://github.com/pandemicsyn/sandbar/commit/0ef5e0ff3e7be5baac5932e87258157a19f6d3c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Decode all captured bytes by default in `stdoutText()` and `stderrText()`, and all supplied bytes in `outputText(bytes)`. Previously these no-argument helpers silently shortened at 16 KiB. Explicit numeric limits and `{ full: true }` remain supported; structured previews retain their 16 KiB default. Capture limits and `truncated` evidence are unchanged, so full decoding cannot recover missing output.

  This deliberately changes an unpublished default: read-only npm registry verification on October 11, 2026 returned HTTP 404 for `sandbar-sdk` (local version `0.0.0`). Code relying on implicit display shortening should use `stdoutPreview()` / `stderrPreview()` or an explicit numeric limit.

- [#55](https://github.com/pandemicsyn/sandbar/pull/55) [`16fc203`](https://github.com/pandemicsyn/sandbar/commit/16fc203ae5257a863b05047aa3ec9f2e592a06ed) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add configured lifetime renewal with `renew()` and `submitRenew()`. Daytona and E2B share seconds-based setup and call shapes, resolve native units upward, preserve acknowledgements when metadata reads fail, and never replay uncertain resets during recovery.

- [#90](https://github.com/pandemicsyn/sandbar/pull/90) [`5445543`](https://github.com/pandemicsyn/sandbar/commit/544554308f470b182fae3251598efd68ea0cd167) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Resolve omitted create and restore network policies from adapter setup, with blocked as the fallback for existing adapters. Daytona uses its configured policy; E2B accepts a blocked/internet setup default. SDK snapshot restore now accepts omitted input while native requests remain fully resolved. New recovery references retain the effective policy.

- [#34](https://github.com/pandemicsyn/sandbar/pull/34) [`6d9bee4`](https://github.com/pandemicsyn/sandbar/commit/6d9bee4884d06dad65fdcc3b7ed61eb2c365aefb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Configure writable-volume cleanup once with `Sandbar.connect(adapter, { cleanup: { storage: "allow-unconfirmed" } })`. Explicit destroy/submitDestroy options override the connection policy; unconfigured connections retain the require-durable default. Compute cleanup retains volumes and reports actual durability without claiming flushed writes.

- [#59](https://github.com/pandemicsyn/sandbar/pull/59) [`b15d608`](https://github.com/pandemicsyn/sandbar/commit/b15d608453f778931c71392eeddc2157ca047899) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add optional immediate listing, directory creation, entry existence and removal APIs. Listings are bounded and sorted; mkdir/remove use ordinary no-replay mutation recovery. Enable E2B native entry existence and explicitly recursive mkdir/remove; document unsupported built-in mappings without shell emulation. Live acceptance remains unrun.

- [#66](https://github.com/pandemicsyn/sandbar/pull/66) [`4a12126`](https://github.com/pandemicsyn/sandbar/commit/4a121264418ad392cce92aae23fc6ebec62fa50b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add E2B process-handle termination with one bounded native SIGKILL request, independently cancellable shared waits and cached outcomes without redispatch. Document PID reuse and descendant limits, preserve native terminal integers, and keep output/wait/detach behavior separate from remote termination. Unsupported or inactive handles reject before a new request.

- [#52](https://github.com/pandemicsyn/sandbar/pull/52) [`2f9c95d`](https://github.com/pandemicsyn/sandbar/commit/2f9c95de558d420e82d42206907e6e4a32c588c3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add finite E2B text streaming through sandbox.processes.start with bounded separate stdout/stderr, ordinary confirmed exit results and prompt local wait/output cancellation and detach. Other adapters and requested runtime deadlines reject before dispatch. Preserve bounded exec binary capture; no process reopening, stdin or remote kill is added.

- [#74](https://github.com/pandemicsyn/sandbar/pull/74) [`cd89f31`](https://github.com/pandemicsyn/sandbar/commit/cd89f3192a4abe3f67614f362117050603ecac91) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add portable directory browsing and metadata, incremental byte transfers, regular-file copy and same-filesystem move. Daytona and E2B implement the artifact workflow with bounded transfers and race-safe publication on compatible private Linux filesystems. Buffered file IO keeps its 1 MiB default and accepts explicit bounds up to 16 MiB. Transfer cancellation and failures retain known effects and staging paths. Add bounded directory traversal with explicit exclusions and incremental UTF-8 text lines with a maximum line length.

- [#71](https://github.com/pandemicsyn/sandbar/pull/71) [`cbace3f`](https://github.com/pandemicsyn/sandbar/commit/cbace3f34e46fe4d84a3379e463f7ab4812212e3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add bounded UTF-8 and byte stdin to ordinary `box.exec`, with explicit adapter opt-in for finite input followed by guest EOF.

- [#53](https://github.com/pandemicsyn/sandbar/pull/53) [`8d1da6a`](https://github.com/pandemicsyn/sandbar/commit/8d1da6a316d0d01e63dffd8526d3ac30426eae0d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add full captured-output decoding and structured stdout/stderr previews while preserving existing text helper defaults and numeric limits.

- [#16](https://github.com/pandemicsyn/sandbar/pull/16) [`52e279e`](https://github.com/pandemicsyn/sandbar/commit/52e279ee4b5a88d7284ffa6e6b3eececf8d062ca) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Prepare the first public SDK and adapter authoring API packages.

- [#76](https://github.com/pandemicsyn/sandbar/pull/76) [`13a76ba`](https://github.com/pandemicsyn/sandbar/commit/13a76ba98c6f6cb8b5dec9f077df4642859a5b2c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add explicit sustained text process output, bounded incremental byte stdin and EOF, status, independent exit observation and process termination for E2B and Daytona. Add awaited live exec callbacks with bounded original-byte capture from a single dispatch. Preserve finite streaming and older adapter behavior, and provide portable build, worker and owned-server examples.

- [#60](https://github.com/pandemicsyn/sandbar/pull/60) [`c953d6c`](https://github.com/pandemicsyn/sandbar/commit/c953d6c43c331a4fb12901a7735159c3c425b750) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `box.preview(port, { signal? })` with ephemeral public or protected HTTP access information. Daytona supports private header authentication; E2B supports explicit public setup and now disables inbound public traffic by default during creation/restore. Unsupported protected E2B token lookup and sandbox-wide Daytona public publication remain explicit, without hidden resume, server start or outbound policy changes.

- [#85](https://github.com/pandemicsyn/sandbar/pull/85) [`18d7c85`](https://github.com/pandemicsyn/sandbar/commit/18d7c85ef91ad1bf4de730f86bcac1d08ccdb211) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Distribute the official Daytona and E2B integrations as separately installed @sandbar-sdk/daytona and @sandbar-sdk/e2b packages. Move the shared binding helper and portable image input types into @sandbar-sdk/adapter. Remove unpublished SDK provider subpaths and native E2B dependencies from core; update imports and install the selected adapter. Preserve provider IDs, defaults, lifecycle and recovery behavior, and coordinate all four packages in the initial lockstep release group.

- [#79](https://github.com/pandemicsyn/sandbar/pull/79) [`e0582ad`](https://github.com/pandemicsyn/sandbar/commit/e0582ad885a379961b7029c62d1054f8ddfd5e04) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add an explicit sustained byte-output profile with typed, bounded original-byte chunks on E2B and Daytona. Preserve text defaults and reject unsupported byte profiles before starting a process.

- [#79](https://github.com/pandemicsyn/sandbar/pull/79) [`995a9c1`](https://github.com/pandemicsyn/sandbar/commit/995a9c16e5419527b9d88f55bc4ab4240034c7d7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped process references and live-only reopening, stdin-preserving disconnection, explicit byte-stream terminals with resize, and named SIGTERM/SIGKILL requests on E2B and Daytona. Add bounded diagnostic line and tail helpers while preserving pipe defaults and independent confirmed exit evidence.

- [#39](https://github.com/pandemicsyn/sandbar/pull/39) [`7d7e381`](https://github.com/pandemicsyn/sandbar/commit/7d7e381f2f4203e7a3846cf560987275b0158d78) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Remove the optional management service and HTTP client. Remove the SDK service-support export, remote recovery envelope and service bindings on resource references. SandbarClient and SandboxHandle now expose the complete SDK connection and sandbox surfaces.

- [#88](https://github.com/pandemicsyn/sandbar/pull/88) [`83108f8`](https://github.com/pandemicsyn/sandbar/commit/83108f8e0c20bc54c2194b350bbe2793ee11da6d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add opt-in `client.sandboxes.with(input, callback, options)` for one owned sandbox with bounded cleanup independent of work cancellation. Export `SandboxCleanupError` with callback outcome, cleanup failure and owned-resource/operation recovery evidence. Manual lifecycle APIs and retained storage remain unchanged.

- [#38](https://github.com/pandemicsyn/sandbar/pull/38) [`e3ea55e`](https://github.com/pandemicsyn/sandbar/commit/e3ea55e6a2696bca8a6baaf24cc5247849e5bdec) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped sandbox references, fresh-connection reopening and current lifecycle inspection for Daytona and E2B. E2B guest operations attach read-only through the pinned client without implicit resume or timeout extension. References carry no credentials or workflow history; lifecycle mutations remain deferred.

- [#24](https://github.com/pandemicsyn/sandbar/pull/24) [`6d7c1b1`](https://github.com/pandemicsyn/sandbar/commit/6d7c1b1b02127c8095066c1940c493e7a596ce2c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add application-owned OpenTelemetry tracing for SDK calls and phases, explicit disablement/provider injection, and bounded safe diagnosticContext. Preserve uncertain effects, cancellation, cleanup and observation-only recovery. Report recovery availability for immutable SDK-validated references without traversing application objects. Include complete, compiled Node/Bun OpenTelemetry and Sentry quickstarts, a Node Datadog tracer bridge, and Node/Bun Datadog OTLP recipes. Preserve existing application error reporting with event-scoped SDK sanitization. Metrics, structured logs and vendor UI qualification remain deferred.

- [#35](https://github.com/pandemicsyn/sandbar/pull/35) [`d38da52`](https://github.com/pandemicsyn/sandbar/commit/d38da5237d1d1f2460ca3a41528ca96e9a2c613f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add explicit direct client and sandbox handle types with snapshot and volume APIs, retaining the compatible common types. Normalize resource caller input errors and report each unmet restore requirement before mutation. Document currently unsupported restore mount choices without removing compatibility fields.

- [#33](https://github.com/pandemicsyn/sandbar/pull/33) [`d186cea`](https://github.com/pandemicsyn/sandbar/commit/d186ceac2ae70665b62de73c2582c3ac05b8f3cb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Expose provider and native ID on snapshot/volume handles, preserve immutable saved resource identities, and expose confirmed partial captures and retained volume references directly on existing errors. Narrow recovered native operation result types without changing saved operation formats. Applications persist ordinary returned resource references themselves; no expanded journal, persistence hook or continuation-advice framework is required.

- [#23](https://github.com/pandemicsyn/sandbar/pull/23) [`09c4916`](https://github.com/pandemicsyn/sandbar/commit/09c491600294ccfde4a48fc8211221d9c591cf34) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped, versioned resource reference descriptors and read-only state capability/profile checks on SDK clients. Create requests can require exact future snapshot guarantees and reject unsupported or unknown evidence before native effects. Recovery remains observation-only. Public snapshot, volume, mount, and lifecycle mutations are deferred.

  The direct capability getter is now asynchronous; await `client.capabilities()` and `box.capabilities()`.

- [#25](https://github.com/pandemicsyn/sandbar/pull/25) [`a9d59b0`](https://github.com/pandemicsyn/sandbar/commit/a9d59b0a4e3d14fa5fbbb6bd5d78dfc7322187b9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped direct SDK snapshot capture, inspect, restore, inventory and explicit deletion, plus retained volumes and verified create-time mounts. Use no-argument provider-native defaults: Daytona stop/capture/restart with fresh execution and E2B filesystem/RAM capture with native resumed-process semantics. E2B restore uses the immutable captured template/build UUID selector and verifies its containing template for snapshot deletion; create-time mounts remain unsupported. Explicit snapshot and volume deletion accept caller-selected artifacts after native identity, scope and dependency checks, while automatic cleanup requires correlated creation evidence. E2B snapshot deletion refuses multi-build containing templates regardless of retained history. Containing-template deletion has no native transactional generation precondition, so concurrent external mutation remains a native limitation. Optional requirements validate the configured default; results and inspected artifacts report preservation and restored execution. Map distinct native profiles with no-replay recovery and explicit unconfirmed writable-mount durability.

- [#69](https://github.com/pandemicsyn/sandbar/pull/69) [`efb6ed7`](https://github.com/pandemicsyn/sandbar/commit/efb6ed7c479bc0a5f60150188064f1eda6f338fd) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use MountSpec arrays on restore, matching create and volume.at descriptors. Support explicit Daytona daytona-default cold filesystem restore with exact selected volume IDs. Preserve selected mounts and acknowledged compute in uncertain restore outcomes. Older hooks reject nonempty arrays unless they declare mountInput: specs. SDK runtime keeps the deprecated empty-object alias in this coordinated release R and R+1; record R when versioning runs and remove the alias at the subsequent API release. Nonempty legacy maps reject with migration guidance.

- [#61](https://github.com/pandemicsyn/sandbar/pull/61) [`8f7512d`](https://github.com/pandemicsyn/sandbar/commit/8f7512db89f2ace144c6f58f442bee5ef1173190) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add UTF-8 readTextFile and writeTextFile helpers using the existing byte file limits, cancellation, overwrite defaults and recovery.

### Patch Changes

- [#65](https://github.com/pandemicsyn/sandbar/pull/65) [`9a74e70`](https://github.com/pandemicsyn/sandbar/commit/9a74e70f94b11471bc995bfc66747d60cb5f61a1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Honor E2B's fixed trusted guest-routing default when native sandbox details omit the domain or return null. Preserve running-state, token, version and auto-resume checks; reject foreign routing without calling mutating connect.

- [#32](https://github.com/pandemicsyn/sandbar/pull/32) [`c8894ca`](https://github.com/pandemicsyn/sandbar/commit/c8894cac9c27e35c6cb85ce75b51b64f88ef922e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report E2B volume create eligibility as unknown after successful inventory, and unavailable after native account authorization denial. Implemented volume CRUD remains distinct from account eligibility and unsupported immutable-ID mounts.

- [#87](https://github.com/pandemicsyn/sandbar/pull/87) [`016cec5`](https://github.com/pandemicsyn/sandbar/commit/016cec5384c9793eaa8d621ebebc689f229abb70) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Validate callback exec deadlines and advertised capture limits before dispatch, preserve original observation failures as causes, and clarify the explicit sustained-output profile. E2B bounded execution now retains validated exit status and available bytes when output retrieval fails, reporting incomplete capture rather than an unknown execution outcome. Callback deadlines remain unsupported on the current native process paths; local cancellation does not guarantee remote termination.

- [#75](https://github.com/pandemicsyn/sandbar/pull/75) [`5756306`](https://github.com/pandemicsyn/sandbar/commit/57563060068f1b24e7b33ed3808cd0182ff02a15) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Preserve possible effects and staging custody after interrupted Daytona filesystem helpers. Retain confirmed stream publication before cleanup so timeout or cancellation cannot erase an applied write; report unfinished cleanup through correlated temporary paths.

- [#80](https://github.com/pandemicsyn/sandbar/pull/80) [`0e3e250`](https://github.com/pandemicsyn/sandbar/commit/0e3e2501be6c811f01c0166ca698ca888ab9ab1e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Stop buffered process lines and final partial lines promptly when their observation signal is aborted. Report pre-aborted process signals with no possible remote effect, without dispatching or consuming the shared signal request.

- [#77](https://github.com/pandemicsyn/sandbar/pull/77) [`7be1177`](https://github.com/pandemicsyn/sandbar/commit/7be117754c84d32fa7015ad1aa285e62821aaf93) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Reject process input after E2B observation is lost and promptly report exec output callback failures while input is still being delivered.

- [#51](https://github.com/pandemicsyn/sandbar/pull/51) [`79dd215`](https://github.com/pandemicsyn/sandbar/commit/79dd215fde00a079cb1c76c2147126f6c4f89ce1) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add caller signals to file reads, align sandbox read/inspection options, and enforce the fixed local read deadline with prompt reader cleanup.
- Updated dependencies [[`3906f76`](https://github.com/pandemicsyn/sandbar/commit/3906f76c6bb7457de304e98080671b45d806f9ca), [`65634f9`](https://github.com/pandemicsyn/sandbar/commit/65634f9c53f37bc2b323fce407e82f19b4b94515), [`790c4c2`](https://github.com/pandemicsyn/sandbar/commit/790c4c27fc17f7c2b61c74d573f53978a3b0a033), [`16fc203`](https://github.com/pandemicsyn/sandbar/commit/16fc203ae5257a863b05047aa3ec9f2e592a06ed), [`5445543`](https://github.com/pandemicsyn/sandbar/commit/544554308f470b182fae3251598efd68ea0cd167), [`b15d608`](https://github.com/pandemicsyn/sandbar/commit/b15d608453f778931c71392eeddc2157ca047899), [`4a12126`](https://github.com/pandemicsyn/sandbar/commit/4a121264418ad392cce92aae23fc6ebec62fa50b), [`2f9c95d`](https://github.com/pandemicsyn/sandbar/commit/2f9c95de558d420e82d42206907e6e4a32c588c3), [`cd89f31`](https://github.com/pandemicsyn/sandbar/commit/cd89f3192a4abe3f67614f362117050603ecac91), [`5756306`](https://github.com/pandemicsyn/sandbar/commit/57563060068f1b24e7b33ed3808cd0182ff02a15), [`cbace3f`](https://github.com/pandemicsyn/sandbar/commit/cbace3f34e46fe4d84a3379e463f7ab4812212e3), [`13a76ba`](https://github.com/pandemicsyn/sandbar/commit/13a76ba98c6f6cb8b5dec9f077df4642859a5b2c), [`c953d6c`](https://github.com/pandemicsyn/sandbar/commit/c953d6c43c331a4fb12901a7735159c3c425b750), [`18d7c85`](https://github.com/pandemicsyn/sandbar/commit/18d7c85ef91ad1bf4de730f86bcac1d08ccdb211), [`e0582ad`](https://github.com/pandemicsyn/sandbar/commit/e0582ad885a379961b7029c62d1054f8ddfd5e04), [`995a9c1`](https://github.com/pandemicsyn/sandbar/commit/995a9c16e5419527b9d88f55bc4ab4240034c7d7), [`7d7e381`](https://github.com/pandemicsyn/sandbar/commit/7d7e381f2f4203e7a3846cf560987275b0158d78), [`e3ea55e`](https://github.com/pandemicsyn/sandbar/commit/e3ea55e6a2696bca8a6baaf24cc5247849e5bdec), [`d186cea`](https://github.com/pandemicsyn/sandbar/commit/d186ceac2ae70665b62de73c2582c3ac05b8f3cb), [`09c4916`](https://github.com/pandemicsyn/sandbar/commit/09c491600294ccfde4a48fc8211221d9c591cf34), [`a9d59b0`](https://github.com/pandemicsyn/sandbar/commit/a9d59b0a4e3d14fa5fbbb6bd5d78dfc7322187b9), [`efb6ed7`](https://github.com/pandemicsyn/sandbar/commit/efb6ed7c479bc0a5f60150188064f1eda6f338fd)]:
  - @sandbar-sdk/adapter@0.1.0
