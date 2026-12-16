# @beachside/adapter

## 0.29.0

### Minor Changes

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add portable idle sleep: `create({ lifecycle: { idleSeconds, wakeOnRequest } })` sleeps a sandbox when idle and, where the adapter supports it, wakes it on a request to its preview URL. `lifecycle.lifetimeSeconds: null` creates a sandbox that never expires on adapters that allow it. Adapters declare `supports.idle` and `lifetime.unlimited`; `capabilities().idle` and `inspect().idleStop` report what keeps a sandbox awake and whether a request wakes it.

- [#451](https://github.com/beachside-compute/beachside/pull/451) [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `detach()` on a process rejects with `UNSUPPORTED`, and changes nothing, where the provider would end the process once you disconnect. Adapters report this with `detachProblem`.

## 0.28.1

### Patch Changes

- [#418](https://github.com/beachside-compute/beachside/pull/418) [`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Release the SDK, adapter, and CLI tracing and Cloud reporting updates together:

  - `@beachside/adapter`: preserve adapter setup `lifecycle.lifetimeSeconds` and network allowlist metadata on bound adapters for trace TTL and restricted-network checks.
  - `beachside`: default-on Cloud tracing when signed in, `client.flush()`, `cloud.trace`, `traceId` on `SandboxHandle` and `diagnosticContext()`, local `beachside login` session fallback, explicit GitHub Actions OIDC opt-in, sandbox-wide `OTEL_RESOURCE_ATTRIBUTES`, and `beachside/reporting` trace helpers.
  - `@beachside/cli`: bump `beachside` dependency to include the new `beachside/reporting` tracing exports alongside the CLI tracing reliability and DX improvements.

## 0.28.0

### Minor Changes

- [#373](https://github.com/beachside-compute/beachside/pull/373) [`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Secrets for sandboxes. Wrap a create `env` value in `secret()` and Beachside never prints it, saves it in a recovery reference or puts it in an error message.

  - **Plain:** `secret(value)` gives the sandbox the real value, for Tailscale, SSH, signing or decryption keys. It works wherever create `env` does, and on snapshot restores.
  - **Provider-brokered:** `secret(value, { for: "anthropic" })` or `{ hosts: [...] }` keeps the value out of the sandbox: the sandbox sees a placeholder and the provider's egress proxy adds the value to HTTPS requests for those hosts. Adapters that cannot broker refuse before creating anything, never falling back to plain env. The type requires `for` or `hosts`. Presets: `anthropic`, `openai`, `github`, `github-api` and `npm`.
  - **Capabilities:** `capabilities().secrets.brokered` reports how a connection brokers, or `null`.
  - **Adapter authors:** `supports.secrets` declares brokered delivery (`header` or `placeholder`), Basic auth, wildcard hosts and a limit; `CreateInput.secrets` carries the bindings. Helpers: `secretHeadersByHost`, `envWithSecretPlaceholders`, `redactSecrets`.

## 0.27.0

No changes in this release.

## 0.26.0

No changes in this release.

## 0.25.0

### Patch Changes

- [#316](https://github.com/beachside-compute/beachside/pull/316) [`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Report each sandbox's size and region to Beachside Cloud for cost estimates. The CLI and the SDK's cloud sync send optional `resources` (`{ vcpus, memoryMiB }`, observed through `SandboxInfo.resources` when the adapter reads it, else as requested) and `region` (the provider's own label) when they confirm a create. New `beachside suspend` and `beachside resume` commands use the provider's native suspension and record the sandbox as `suspended` while it sleeps; the SDK reports a confirmed `suspend()` and `resume()` on sandboxes it created the same way. Bound adapters expose the `resources` and `region` their config asks for, so the SDK can fall back to them. `fleetStatus("suspended")` is `"sleeping"`, as in the fleet. Needs a Beachside Cloud that accepts these fields.

## 0.24.0

No changes in this release.

## 0.23.0

No changes in this release.

## 0.22.1

No changes in this release.

## 0.22.0

No changes in this release.

## 0.21.1

No changes in this release.

## 0.21.0

No changes in this release.

## 0.20.0

No changes in this release.

## 0.19.0

### Minor Changes

- [#257](https://github.com/beachside-compute/beachside/pull/257) [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add provider-native SSH targets. `client.capabilities().ssh` reports whether the adapter returns them, without contacting the provider, and `box.sshTarget({ publicKey? })` resolves host, port, username, authentication, host keys, TLS proxy and expiry for a running sandbox. boxd, Daytona, Upstash Box, Freestyle, exe.dev, Boat and Runloop implement it; adapters without the hook report `unsupported`.

### Patch Changes

- [#254](https://github.com/beachside-compute/beachside/pull/254) [`27307c6`](https://github.com/beachside-compute/beachside/commit/27307c618714fa6103901f8f31136faee3ffa3ff) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `Beachside.connect` no longer needs `config: {}` when every field of the adapter's config is optional (E2B, Freestyle and others); a left-out `config` is validated as `{}`. Adapters with a required config field still require `config` at compile time, and a missing field is named in the error (`Invalid configuration: target`) instead of a bare `Invalid configuration`.

## 0.18.0

### Minor Changes

- [#251](https://github.com/beachside-compute/beachside/pull/251) [`720d4f7`](https://github.com/beachside-compute/beachside/commit/720d4f73b6a8108ac4621407fe5076393fd9b535) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - **Breaking:** E2B, Freestyle and Archil scopes no longer fingerprint the API key. Each provider authorizes every call with the current key, so scope is now the service plus its endpoint (and region for Archil), and saved references keep working after a key rotation. E2B also drops the default template from its scope and sandbox markers. References and E2B sandboxes saved by earlier versions do not reopen; recreate them.

  `adapterSuite` fixtures can now omit `alternate` when a provider has one fixed endpoint, and can pass `rotatedCredentials` to check that another key for the same account keeps the scope.

## 0.17.1

No changes in this release.

## 0.17.0

No changes in this release.

## 0.16.1

No changes in this release.

## 0.16.0

### Minor Changes

- [#226](https://github.com/beachside-compute/beachside/pull/226) [`4f6ad78`](https://github.com/beachside-compute/beachside/commit/4f6ad7836c2f10c3cbcf7c02adbb7428052e2702) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside init` sets up providers. In a terminal it is a guided setup: pick several providers at once, paste each key (hidden), answer the adapter's own questions, keep new keys in the OS keychain, check that every provider accepts its key, try a sandbox on each, and save one profile per provider with one default. Everywhere else, and with `--json`, `--no-input`, `BEACHSIDE_NO_INPUT=1` or `CI`, it never asks: `beachside init <provider> --api-key env:NAME --set key=value` does the same job, exits 2 with `error.known.missing` when an answer is missing, and saves nothing when the provider rejects the key. The guided setup prints those commands at the end.

  Credentials can now be `keychain://service/account` references, read from the macOS Keychain or a Linux Secret Service keyring. Adapter setup gains `defaults`, config a new profile starts with; Daytona's starts on the `daytona-small` image.

## 0.15.0

### Minor Changes

- [#211](https://github.com/pandemicsyn/beachside/pull/211) [`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Adapters can declare `setup`: the environment variable for each credential and config setting, a description, and a link to where a person gets it when there is one. `alternatives` lists credentials that stand in for each other (exe.dev takes an API key or an SSH key). Every official adapter now declares its own, and the CLI reads them from the installed adapter instead of keeping its own table, so third-party adapters that declare `setup` get environment-only settings too. Missing-setting errors and `beachside providers` link to where each value comes from, and `providers` lists the profiles that use each provider. Its JSON rows add `known` (false when the adapter failed to load or declares no setup, in which case `missingEnv` is empty and the text says the settings are unknown) and `needs`, with each missing value's description and link.

  New `beachside profile ls | show | use | rm` commands list profiles, explain where each setting comes from without revealing credentials, change the default and remove profiles. `profile show` reports `ready` (true, false, or null when the adapter declares no setup) and what the profile still `needs`. `use` and `rm` rewrite `beachside.json` atomically under a lock, keeping its file mode. `profile rm` refuses while stored sandboxes, snapshots or images use the profile, unless `--force`.

  `beachside.json` has a published JSON Schema (https://beachside.run/schema/beachside.json, also printed by `beachside schema config`), and the file accepts a `$schema` key so editors can complete and check it. The schema requires each profile to name a `provider` or a `module`.

  `beachside doctor` now checks that the provider accepts the credentials with one read of its sandbox listing. A rejected key exits 5 (`UNAUTHENTICATED` or `FORBIDDEN`) with the profile name and where to get a new key, here and on any command that connects, instead of an internal error with an unknown outcome.

  `beachside providers` no longer marks boxd and Freestyle experimental, and lists providers in the docs' order.

- [#212](https://github.com/pandemicsyn/beachside/pull/212) [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Sandboxes now reach the internet unless you ask otherwise. boxd, E2B, Vercel, Modal, Runloop, Freestyle and Archil default to `network: "internet"` instead of `blocked`; set `network: "blocked"` or an allowlist to restrict egress. Daytona keeps its tier-managed `daytona-default`. Boat and exe.dev no longer require `network: "internet"` in setup, and the CLI no longer needs `BOAT_NETWORK` or `EXE_NETWORK`; `BOXD_NETWORK`, `RUNLOOP_NETWORK`, `FREESTYLE_NETWORK` and `ARCHIL_NETWORK` stay optional, for `blocked` or (Archil Free plan) `archil-managed`. An adapter that declares no `defaultNetworkPolicy` now defaults to `internet`, or to its only policy when `supports.network` lists one. Connections that relied on the old blocked default and reopen sandboxes created that way should set `network: "blocked"` explicitly.

## 0.14.0

No changes in this release.

## 0.13.0

### Minor Changes

- [#194](https://github.com/pandemicsyn/beachside/pull/194) [`f95dce3`](https://github.com/pandemicsyn/beachside/commit/f95dce3c58353ed8ea14b23c5205f1619e4e374b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Egress allowlists: set `network: { allow: ["registry.npmjs.org", "*.github.com", "10.0.0.0/8"] }` in adapter setup to let sandboxes reach only those hosts and IPv4 ranges. Supported on E2B, Vercel, Modal, Runloop, Archil (paid plans), Daytona (Tier 3+; hosts or ranges, not both) and Freestyle (IPv4 ranges only); where the provider reports the list back, the adapter checks it recorded exactly that list. Modal also gains `network: "internet"`; it previously always blocked egress.

- [#196](https://github.com/pandemicsyn/beachside/pull/196) [`9e3ab39`](https://github.com/pandemicsyn/beachside/commit/9e3ab396c38a718c9f26693073d6b6c93ad80972) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Previews on more providers. Daytona's `preview: { access: "public" }` now returns an expiring signed URL for one port (`preview.expiresInSeconds`, default 1 hour) instead of rejecting, and previews gain an optional `expiresAt`. Modal gets `box.preview(port)`: protected by default through a connect token sent as a bearer header, or public tunnels for `preview.ports` declared at create (public tunnels need `network: "internet"` or an allowlist, because Modal refuses open ports on a blocked network). Boat gets public previews through its host-port API.

- [#198](https://github.com/pandemicsyn/beachside/pull/198) [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `box.fork()`, `box.submitFork()` and `box.checkFork()`. A fork copies a running sandbox with the provider's native fork; adapters without one reject with `UNSUPPORTED`, and Beachside never emulates a fork with a snapshot and restore. `capabilities().fork` reports what a fork keeps, how the source is interrupted, whether processes resume and whether the fork's lifecycle is independent. boxd, E2B and Archil fork natively with memory and running processes. Adapters declare a fork with the new `sandboxFork` session hook; uncertain forks recover through operation kind `sandbox_fork`.

## 0.12.0

No changes in this release.

## 0.11.0

### Minor Changes

- [#187](https://github.com/pandemicsyn/beachside/pull/187) [`ae8c05a`](https://github.com/pandemicsyn/beachside/commit/ae8c05aadf2841f734c9c66223043290d587b9ef) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Snapshots can carry labels. `snapshot({ labels })` sets them at capture where the adapter keeps them, and `snapshots.list({ labels })` keeps only matching snapshots.

  - **Adapters:** an adapter opts in with `snapshotCapture.labels: true`, and listed `SnapshotInfo` reports `labels`. Elsewhere a labelled capture is rejected before anything is captured.
  - **Capability:** `capabilities().snapshots.capture.value.labels` says whether labels are kept.
  - **Runloop:** labels are stored as snapshot metadata, next to the adapter's own `beachside_` keys, which stay reserved.
  - **Setup:** `box.runSetup()` takes `env` for every step, kept out of the digest, and `runStartup: false`, which records startup steps without running them so a snapshot can be taken in between.

  `Setup.parallel([...steps])` runs setup steps at the same time as one step; its steps' events and output carry `step.group`.

## 0.10.0

No changes in this release.

## 0.9.0

### Minor Changes

- [#159](https://github.com/pandemicsyn/beachside/pull/159) [`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make provider setup consistent. Every first-party package now exports its definition as `<provider>Adapter` and a factory named after the provider: `boxd()`, `boat()`, `runloop()`, `modal()` and `vercel()` join `daytona()` and `e2b()`. Docs, examples and skills show the split form, `Beachside.connect({ adapter, credentials, config })`, which works for every adapter.

  Breaking for Vercel: the definition is now `vercelAdapter`, and `vercel` is the factory. Replace `adapter: vercel` with `adapter: vercelAdapter`, or call `Beachside.connect(vercel({ token, teamId, projectId }))`. Passing a factory where a definition belongs now fails with `INVALID_ARGUMENT` and names both forms.

## 0.8.0

### Minor Changes

- [#148](https://github.com/pandemicsyn/beachside/pull/148) [`29f6896`](https://github.com/pandemicsyn/beachside/commit/29f689625b95d054f6c291cf60f34f8c97a53484) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `snapshotSuite` to `@beachside/adapter/testing`: a shared snapshot conformance check (exact preserve plan, capture matches plan, saved reference reopens, restore into a new sandbox with the captured files, listing or an `UNSUPPORTED` list, and deletion) that adapter authors run against their fixtures through the public client.

- [#152](https://github.com/pandemicsyn/beachside/pull/152) [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.list()` items now carry `labels` (the labels set at create, without adapter markers; `null` where the provider keeps none) and `createdAt` (the provider's creation time, or `null`). Daytona, E2B, Vercel and Modal report labels; Daytona, E2B (start time), Vercel, boxd and Runloop report creation time. Adapters add them with the new `listedLabels` and `listedTime` helpers. The CLI's `ls --remote` shows both, and the new `beachside gc --label k=v [--older-than 2h] [--dry-run]` destroys provider-listed sandboxes whose labels match, such as those a killed CI job left behind, and drops their store records. Durations also accept days, like `1d`.

- [#146](https://github.com/pandemicsyn/beachside/pull/146) [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Set the sandbox lifetime the same way everywhere. Every adapter now takes `lifecycle: { lifetimeSeconds }` in setup, defaulting to 900 seconds; E2B, Vercel and Modal `timeoutSeconds`, Daytona `ttlMinutes` and boxd's top-level `lifetimeSeconds` still work but are deprecated. `create({ lifecycle: { lifetimeSeconds } })` overrides it for one sandbox, and `capabilities().lifetime` reports the accepted range. The CLI adds `create --ttl` and `run --ttl`.

- [#156](https://github.com/pandemicsyn/beachside/pull/156) [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Rename the project to Beachside. Packages are `beachside` and `@beachside/*`; the exports are `Beachside`, `BeachsideClient`, `DirectBeachsideClient` and `BeachsideError`; list coverage `"sandbar-managed"` is now `"managed"`; telemetry spans and attributes use `beachside.*`. The CLI command is `beachside`, with settings in `~/.config/beachside/beachside.json` and `BEACHSIDE_*` environment variables. Labels, metadata and names written onto provider resources now use the `beachside` prefix, so resources created by earlier releases are no longer recognized.

- [#150](https://github.com/pandemicsyn/beachside/pull/150) [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `snapshot.restore()` takes the create options `env`, `labels` and `lifecycle: { lifetimeSeconds }`. Adapters declare which they apply in `snapshotRestore.options` (shown in `capabilities().snapshots.restore`); anything else rejects before allocation. The CLI now accepts `--env`, `--label` and `--ttl` with `--snapshot`.

- [#136](https://github.com/pandemicsyn/beachside/pull/136) [`4a074ab`](https://github.com/pandemicsyn/beachside/commit/4a074ab86d513b4b923a387692479f9011f0ba0e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `Preserve` constants (`Preserve.FILESYSTEM`, `Preserve.FILESYSTEM_AND_MEMORY`) for choosing what snapshots and suspension keep. E2B accepts `snapshots: { preserve }` for filesystem-only captures, and `lifecycle.suspension.preserve` is now an exact choice: `Preserve.FILESYSTEM` pauses without memory, and resumes from disk only, so `resume()` reports fresh execution. Previously a filesystem setting on E2B still kept memory. E2B snapshots listed without Beachside history now report unknown preservation instead of assuming memory. `snapshots.list()`, `volumes.list()` and `images.list()` now default to a page of 50 when called without a `limit`.

## 0.7.0

### Minor Changes

- [#122](https://github.com/pandemicsyn/sandbar/pull/122) [`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the portable `resources: { vcpus, memoryMiB }` adapter setting, given as minimums, and `inspect().resources`, which reports the size a sandbox actually has or `unknown`. Adapter authors get `ResourceMinimums`, `SandboxResources` and `smallestSize()`, which picks the smallest native size that meets the minimums and otherwise throws `UNSUPPORTED` naming the largest size. `SandboxInfo.resources` is optional for adapters; the SDK always fills it in.

## 0.6.0

### Minor Changes

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.create({ env })` sets environment variables for every command, process and terminal in the sandbox, including after reopening; a per-call `env` overrides a name. Daytona, E2B and Vercel map it to their native create-time environment. Adapters opt in with `supports.createEnv`, reported as `capabilities().createEnv`; elsewhere (boxd) `create({ env })` rejects with `UnsupportedFeatureError` before allocating anything. Values are never saved in recovery references or tokens, and never appear in telemetry or error messages.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `client.images.get()`, `client.images.list()` and image handles with `inspect()`, `delete()` and `submitDelete()`. `images.build()` results now include `reference`, an image resource reference whose ownership is `verified-created` only when the adapter proved the build created it. Adapters opt in with the `imageInspect`, `imageList`/`imageListCoverage` and `imageDelete` hooks, and `capabilities().imageManagement` reports what a connection supports; a missing hook rejects with `UNSUPPORTED`. Image deletion follows the snapshot deletion rules: scope checks, no deletion of borrowed images as a side effect, `OUTCOME_UNKNOWN` on an unconfirmed result and no replay.

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `sandboxes.list({ cursor?, limit? })`: a bounded page of sandboxes with `id`, `state` and a `reference` that `sandboxes.get()` reopens, plus `coverage` (`provider-scope` or `sandbar-managed`), matching `snapshots.list()` and `volumes.list()`. Adapters implement the optional `sandboxList` hook and return `reference: null` when native evidence cannot verify identity; listed references never claim ownership, generation or creation receipts the provider does not show. Daytona and E2B list Sandbar-created sandboxes with `verified-created` references; boxd and Vercel list with `unknown` ownership. `operations.inventory()` is unchanged and is derived from `sandboxList` when an adapter only implements the new hook.

## 0.5.0

No changes in this release.

## 0.4.0

### Minor Changes

- [#114](https://github.com/pandemicsyn/sandbar/pull/114) [`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `capabilities()` reports `imageBuild`: whether `images.build()` can turn an OCI image into a prepared image on this connection.

## 0.3.0

### Minor Changes

- [#109](https://github.com/pandemicsyn/sandbar/pull/109) [`321ae0c`](https://github.com/pandemicsyn/sandbar/commit/321ae0c97a0d35568d3e109f32d9bc60e01fed3f) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use the same network names on every adapter. Configure `network: "blocked" | "internet"` in adapter setup and, where needed, `create({ network })` or `restore({ network })`. Vercel accepts `blocked` and `internet` in place of `vercel-deny-all` and `vercel-allow-all`. Daytona adds `internet`, which requires an organization without limited sandbox egress and never falls back to the tier-dependent `daytona-default`. The `networkPolicy` option and Vercel's native names keep working and are deprecated. Adapters can declare `networkPolicyAliases` so the SDK resolves deprecated names before support checks.

- [#110](https://github.com/pandemicsyn/sandbar/pull/110) [`ce1084f`](https://github.com/pandemicsyn/sandbar/commit/ce1084fed499651b9763af4ba9152e11bac10e5c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Make every adapter's defaults work on first use, and match lifetime limits to each provider.

  - Daytona now defaults to `network: "daytona-default"`, which every account tier can create. Strict `blocked` egress stays available when you select it. Connections that relied on the old implicit `blocked` default must set `network: "blocked"` to reopen sandboxes created that way.
  - E2B and boxd now default to `preview.access: "public"`, matching each provider's native default, so `box.preview(port)` works without extra setup. Select `preview.access: "protected"` to keep sandboxes closed to inbound traffic.
  - Vercel now defaults to the `vercel/sandbox/universal:latest` image, so processes and terminals work without extra setup. Set `image: "vercel/sandbox/node:24"` to keep using sandboxes and snapshots created with the previous default.
  - Every adapter now defaults to a 15-minute sandbox lifetime. Daytona previously defaulted to 60 minutes; E2B and Vercel previously defaulted to 5 minutes.
  - Lifetime and renewal limits now match the providers. E2B and Vercel accept up to 24 hours, their longest plan limit; each provider still enforces lower plan limits. Daytona and boxd no longer impose a maximum, because neither provider documents one.
  - Renewal capabilities omit `maxSeconds` when the provider has no maximum.

## 0.2.0

No changes in this release.

## 0.1.0

### Minor Changes

- [#89](https://github.com/pandemicsyn/sandbar/pull/89) [`3906f76`](https://github.com/pandemicsyn/sandbar/commit/3906f76c6bb7457de304e98080671b45d806f9ca) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add canonical ConnectOptions and CloseOptions with setup cancellation and bounded local waits. Compatibility change: connect defaults to 30 seconds and each close wait defaults to 5 seconds. An abandoned setup releases local resources, including late registrations, without deleting remote resources. Close starts cleanup once; later calls can wait on the same attempt after a timeout or abort. Adapter host cleanup diagnostics cannot replace initiating failures.

- [#82](https://github.com/pandemicsyn/sandbar/pull/82) [`65634f9`](https://github.com/pandemicsyn/sandbar/commit/65634f9c53f37bc2b323fce407e82f19b4b94515) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Allow explicitly configured adapter default network policies, truthful block-backed volume metadata and preserved-connection suspend/resume results. Preserve acknowledged create identities as normal sandbox references with separate expiry/readiness facts through partial setup and reference-save failures. Add the experimental external boxd implementation and offline/packed qualification without changing built-in defaults or claiming live support.

- [#58](https://github.com/pandemicsyn/sandbar/pull/58) [`790c4c2`](https://github.com/pandemicsyn/sandbar/commit/790c4c27fc17f7c2b61c74d573f53978a3b0a033) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Allow omitted and labels-only creation inputs using adapter defaults. E2B reuses its configured template (including base); Daytona accepts an explicit setup environment. Per-call environments retain precedence, validation and scope checks before required native create dispatch.

- [#55](https://github.com/pandemicsyn/sandbar/pull/55) [`16fc203`](https://github.com/pandemicsyn/sandbar/commit/16fc203ae5257a863b05047aa3ec9f2e592a06ed) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add configured lifetime renewal with `renew()` and `submitRenew()`. Daytona and E2B share seconds-based setup and call shapes, resolve native units upward, preserve acknowledgements when metadata reads fail, and never replay uncertain resets during recovery.

- [#90](https://github.com/pandemicsyn/sandbar/pull/90) [`5445543`](https://github.com/pandemicsyn/sandbar/commit/544554308f470b182fae3251598efd68ea0cd167) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Resolve omitted create and restore network policies from adapter setup, with blocked as the fallback for existing adapters. Daytona uses its configured policy; E2B accepts a blocked/internet setup default. SDK snapshot restore now accepts omitted input while native requests remain fully resolved. New recovery references retain the effective policy.

- [#59](https://github.com/pandemicsyn/sandbar/pull/59) [`b15d608`](https://github.com/pandemicsyn/sandbar/commit/b15d608453f778931c71392eeddc2157ca047899) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add optional immediate listing, directory creation, entry existence and removal APIs. Listings are bounded and sorted; mkdir/remove use ordinary no-replay mutation recovery. Enable E2B native entry existence and explicitly recursive mkdir/remove; document unsupported built-in mappings without shell emulation. Live acceptance remains unrun.

- [#66](https://github.com/pandemicsyn/sandbar/pull/66) [`4a12126`](https://github.com/pandemicsyn/sandbar/commit/4a121264418ad392cce92aae23fc6ebec62fa50b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add E2B process-handle termination with one bounded native SIGKILL request, independently cancellable shared waits and cached outcomes without redispatch. Document PID reuse and descendant limits, preserve native terminal integers, and keep output/wait/detach behavior separate from remote termination. Unsupported or inactive handles reject before a new request.

- [#52](https://github.com/pandemicsyn/sandbar/pull/52) [`2f9c95d`](https://github.com/pandemicsyn/sandbar/commit/2f9c95de558d420e82d42206907e6e4a32c588c3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add finite E2B text streaming through sandbox.processes.start with bounded separate stdout/stderr, ordinary confirmed exit results and prompt local wait/output cancellation and detach. Other adapters and requested runtime deadlines reject before dispatch. Preserve bounded exec binary capture; no process reopening, stdin or remote kill is added.

- [#74](https://github.com/pandemicsyn/sandbar/pull/74) [`cd89f31`](https://github.com/pandemicsyn/sandbar/commit/cd89f3192a4abe3f67614f362117050603ecac91) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add portable directory browsing and metadata, incremental byte transfers, regular-file copy and same-filesystem move. Daytona and E2B implement the artifact workflow with bounded transfers and race-safe publication on compatible private Linux filesystems. Buffered file IO keeps its 1 MiB default and accepts explicit bounds up to 16 MiB. Transfer cancellation and failures retain known effects and staging paths. Add bounded directory traversal with explicit exclusions and incremental UTF-8 text lines with a maximum line length.

- [#71](https://github.com/pandemicsyn/sandbar/pull/71) [`cbace3f`](https://github.com/pandemicsyn/sandbar/commit/cbace3f34e46fe4d84a3379e463f7ab4812212e3) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add bounded UTF-8 and byte stdin to ordinary `box.exec`, with explicit adapter opt-in for finite input followed by guest EOF.

- [#76](https://github.com/pandemicsyn/sandbar/pull/76) [`13a76ba`](https://github.com/pandemicsyn/sandbar/commit/13a76ba98c6f6cb8b5dec9f077df4642859a5b2c) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add explicit sustained text process output, bounded incremental byte stdin and EOF, status, independent exit observation and process termination for E2B and Daytona. Add awaited live exec callbacks with bounded original-byte capture from a single dispatch. Preserve finite streaming and older adapter behavior, and provide portable build, worker and owned-server examples.

- [#60](https://github.com/pandemicsyn/sandbar/pull/60) [`c953d6c`](https://github.com/pandemicsyn/sandbar/commit/c953d6c43c331a4fb12901a7735159c3c425b750) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `box.preview(port, { signal? })` with ephemeral public or protected HTTP access information. Daytona supports private header authentication; E2B supports explicit public setup and now disables inbound public traffic by default during creation/restore. Unsupported protected E2B token lookup and sandbox-wide Daytona public publication remain explicit, without hidden resume, server start or outbound policy changes.

- [#85](https://github.com/pandemicsyn/sandbar/pull/85) [`18d7c85`](https://github.com/pandemicsyn/sandbar/commit/18d7c85ef91ad1bf4de730f86bcac1d08ccdb211) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Distribute the official Daytona and E2B integrations as separately installed @sandbar-sdk/daytona and @sandbar-sdk/e2b packages. Move the shared binding helper and portable image input types into @sandbar-sdk/adapter. Remove unpublished SDK provider subpaths and native E2B dependencies from core; update imports and install the selected adapter. Preserve provider IDs, defaults, lifecycle and recovery behavior, and coordinate all four packages in the initial lockstep release group.

- [#79](https://github.com/pandemicsyn/sandbar/pull/79) [`e0582ad`](https://github.com/pandemicsyn/sandbar/commit/e0582ad885a379961b7029c62d1054f8ddfd5e04) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add an explicit sustained byte-output profile with typed, bounded original-byte chunks on E2B and Daytona. Preserve text defaults and reject unsupported byte profiles before starting a process.

- [#79](https://github.com/pandemicsyn/sandbar/pull/79) [`995a9c1`](https://github.com/pandemicsyn/sandbar/commit/995a9c16e5419527b9d88f55bc4ab4240034c7d7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped process references and live-only reopening, stdin-preserving disconnection, explicit byte-stream terminals with resize, and named SIGTERM/SIGKILL requests on E2B and Daytona. Add bounded diagnostic line and tail helpers while preserving pipe defaults and independent confirmed exit evidence.

- [#39](https://github.com/pandemicsyn/sandbar/pull/39) [`7d7e381`](https://github.com/pandemicsyn/sandbar/commit/7d7e381f2f4203e7a3846cf560987275b0158d78) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Remove the optional management service and HTTP client. Remove the SDK service-support export, remote recovery envelope and service bindings on resource references. SandbarClient and SandboxHandle now expose the complete SDK connection and sandbox surfaces.

- [#38](https://github.com/pandemicsyn/sandbar/pull/38) [`e3ea55e`](https://github.com/pandemicsyn/sandbar/commit/e3ea55e6a2696bca8a6baaf24cc5247849e5bdec) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped sandbox references, fresh-connection reopening and current lifecycle inspection for Daytona and E2B. E2B guest operations attach read-only through the pinned client without implicit resume or timeout extension. References carry no credentials or workflow history; lifecycle mutations remain deferred.

- [#33](https://github.com/pandemicsyn/sandbar/pull/33) [`d186cea`](https://github.com/pandemicsyn/sandbar/commit/d186ceac2ae70665b62de73c2582c3ac05b8f3cb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Expose provider and native ID on snapshot/volume handles, preserve immutable saved resource identities, and expose confirmed partial captures and retained volume references directly on existing errors. Narrow recovered native operation result types without changing saved operation formats. Applications persist ordinary returned resource references themselves; no expanded journal, persistence hook or continuation-advice framework is required.

- [#23](https://github.com/pandemicsyn/sandbar/pull/23) [`09c4916`](https://github.com/pandemicsyn/sandbar/commit/09c491600294ccfde4a48fc8211221d9c591cf34) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped, versioned resource reference descriptors and read-only state capability/profile checks on SDK clients. Create requests can require exact future snapshot guarantees and reject unsupported or unknown evidence before native effects. Recovery remains observation-only. Public snapshot, volume, mount, and lifecycle mutations are deferred.

  The direct capability getter is now asynchronous; await `client.capabilities()` and `box.capabilities()`.

- [#25](https://github.com/pandemicsyn/sandbar/pull/25) [`a9d59b0`](https://github.com/pandemicsyn/sandbar/commit/a9d59b0a4e3d14fa5fbbb6bd5d78dfc7322187b9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add scoped direct SDK snapshot capture, inspect, restore, inventory and explicit deletion, plus retained volumes and verified create-time mounts. Use no-argument provider-native defaults: Daytona stop/capture/restart with fresh execution and E2B filesystem/RAM capture with native resumed-process semantics. E2B restore uses the immutable captured template/build UUID selector and verifies its containing template for snapshot deletion; create-time mounts remain unsupported. Explicit snapshot and volume deletion accept caller-selected artifacts after native identity, scope and dependency checks, while automatic cleanup requires correlated creation evidence. E2B snapshot deletion refuses multi-build containing templates regardless of retained history. Containing-template deletion has no native transactional generation precondition, so concurrent external mutation remains a native limitation. Optional requirements validate the configured default; results and inspected artifacts report preservation and restored execution. Map distinct native profiles with no-replay recovery and explicit unconfirmed writable-mount durability.

- [#69](https://github.com/pandemicsyn/sandbar/pull/69) [`efb6ed7`](https://github.com/pandemicsyn/sandbar/commit/efb6ed7c479bc0a5f60150188064f1eda6f338fd) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Use MountSpec arrays on restore, matching create and volume.at descriptors. Support explicit Daytona daytona-default cold filesystem restore with exact selected volume IDs. Preserve selected mounts and acknowledged compute in uncertain restore outcomes. Older hooks reject nonempty arrays unless they declare mountInput: specs. SDK runtime keeps the deprecated empty-object alias in this coordinated release R and R+1; record R when versioning runs and remove the alias at the subsequent API release. Nonempty legacy maps reject with migration guidance.

### Patch Changes

- [#75](https://github.com/pandemicsyn/sandbar/pull/75) [`5756306`](https://github.com/pandemicsyn/sandbar/commit/57563060068f1b24e7b33ed3808cd0182ff02a15) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Preserve possible effects and staging custody after interrupted Daytona filesystem helpers. Retain confirmed stream publication before cleanup so timeout or cancellation cannot erase an applied write; report unfinished cleanup through correlated temporary paths.
