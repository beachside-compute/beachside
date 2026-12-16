# @beachside/boxd

## 0.29.0

### Minor Changes

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd sleeps idle machines with `lifecycle.idleSeconds` and wakes them on a preview request. `sleep: "standby"` keeps memory in RAM instead of hibernating, `idle.ignoreOutbound` lets only inbound connections keep a machine awake, and `create({ lifecycle: { lifetimeSeconds: null } })` keeps a machine until you destroy it.

- [#451](https://github.com/beachside-compute/beachside/pull/451) [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd machines keep bot protection on by default, so crawlers no longer wake them or stop them sleeping; preview URLs are not affected, and `botProtection: "off"` restores the old behavior. `detach()` leaves a process running after your program exits on images that run systemd, including boxd's default, and rejects with `UNSUPPORTED` on images where boxd ends it.

### Patch Changes

- Updated dependencies [[`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279), [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45)]:
  - @beachside/adapter@0.29.0

## 0.28.1

### Patch Changes

- Updated dependencies [[`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7)]:
  - @beachside/adapter@0.28.1

## 0.28.0

### Minor Changes

- [#376](https://github.com/beachside-compute/beachside/pull/376) [`7c66c47`](https://github.com/beachside-compute/beachside/commit/7c66c4765237db202fa91b7021a9b0e636b1234b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Brokered secrets: `secret(value, { hosts })` becomes a private unattached boxd secret bound to those hosts and listed in the machine spec, so the machine only holds a `bxds_` placeholder. Needs the default image; destroy deletes the secret once no machine lists it.

### Patch Changes

- Updated dependencies [[`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab)]:
  - @beachside/adapter@0.28.0

## 0.27.1

### Patch Changes

- [#371](https://github.com/beachside-compute/beachside/pull/371) [`6c6dd07`](https://github.com/beachside-compute/beachside/commit/6c6dd0714e7f4dd59ff3fae219d44f8b95ff4abb) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - The `BOXD_ORG` setup hint now says the org can be given by id (`org-…`) or slug.

- [#369](https://github.com/beachside-compute/beachside/pull/369) [`1da91c5`](https://github.com/beachside-compute/beachside/commit/1da91c538cc60f9b842ae54d2b8b32303b0e5f07) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `beachside init` now links to the pages where boxd API keys (https://app.boxd.sh/keys), the boxd org id (https://app.boxd.sh/org) and Vercel access tokens (https://vercel.com/account/settings/tokens) are found, instead of sending people to the boxd CLI.

## 0.27.0

### Minor Changes

- [#334](https://github.com/beachside-compute/beachside/pull/334) [`b030756`](https://github.com/beachside-compute/beachside/commit/b03075624c4fff80402960b615151146e52eb194) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Update `@boxd-sh/sdk` to `0.3.9` (and `@grpc/grpc-js` to `1.14.7`), add protected HTTP previews via per-route proxy auth and machine-scoped `bxdm_` Bearer tokens, set explicit `auth: "off"` on public preview routes, pass `snapshotVersion` on snapshot restores, and refresh boxd documentation and qualification metadata.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [[`f421f2f`](https://github.com/beachside-compute/beachside/commit/f421f2fe530ae08e6e601a50c119291c80e3a849)]:
  - @beachside/adapter@0.25.0

## 0.24.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.24.0

## 0.23.0

### Patch Changes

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

- [#270](https://github.com/beachside-compute/beachside/pull/270) [`5d8b17b`](https://github.com/beachside-compute/beachside/commit/5d8b17bdd5ca6ed763c8d2a24384a57e124c0cf7) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - A create whose machine boxd acknowledged, but whose follow-up call inside the boxd SDK failed, is now read back and verified like any other create. Before, it always ended as a partial outcome, even when the machine was fine.
- Updated dependencies []:
  - @beachside/adapter@0.21.1

## 0.21.0

### Minor Changes

- [#266](https://github.com/beachside-compute/beachside/pull/266) [`d53baaf`](https://github.com/beachside-compute/beachside/commit/d53baaf7afa61bbbebd2604ee48d0b49d056891a) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd and Boat now support create-time `env` (`capabilities().createEnv`), so `create({ env })`, `beachside create --env` and `--grant` work there. boxd writes the variables to a private `/etc/beachside.env` that every command reads first, because boxd's own create-time env never reaches commands on a machine booted from an image; per-call `env` still wins. Boat sends them as its native per-sandbox env.

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.21.0

## 0.20.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.20.0

## 0.19.0

### Minor Changes

- [#257](https://github.com/beachside-compute/beachside/pull/257) [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add provider-native SSH targets. `client.capabilities().ssh` reports whether the adapter returns them, without contacting the provider, and `box.sshTarget({ publicKey? })` resolves host, port, username, authentication, host keys, TLS proxy and expiry for a running sandbox. boxd, Daytona, Upstash Box, Freestyle, exe.dev, Boat and Runloop implement it; adapters without the hook report `unsupported`.

### Patch Changes

- Updated dependencies [[`27307c6`](https://github.com/beachside-compute/beachside/commit/27307c618714fa6103901f8f31136faee3ffa3ff), [`49fec49`](https://github.com/beachside-compute/beachside/commit/49fec49fa4c7e7cc4d65dfee56cc6e78efe53a62)]:
  - @beachside/adapter@0.19.0

## 0.18.0

### Minor Changes

- [#252](https://github.com/beachside-compute/beachside/pull/252) [`f189cf5`](https://github.com/beachside-compute/beachside/commit/f189cf595e467a4688a28b8607d0aaf6d06d12ca) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd accepts a member key fenced to any org it belongs to, not only the user's default org; machines, disks and snapshots still go to the configured `org`. Modal looks up the App once at connect and no longer repeats the lookup before every list, reopen, create and delete.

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

- [#211](https://github.com/pandemicsyn/beachside/pull/211) [`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Adapters can declare `setup`: the environment variable for each credential and config setting, a description, and a link to where a person gets it when there is one. `alternatives` lists credentials that stand in for each other (exe.dev takes an API key or an SSH key). Every official adapter now declares its own, and the CLI reads them from the installed adapter instead of keeping its own table, so third-party adapters that declare `setup` get environment-only settings too. Missing-setting errors and `beachside providers` link to where each value comes from, and `providers` lists the profiles that use each provider. Its JSON rows add `known` (false when the adapter failed to load or declares no setup, in which case `missingEnv` is empty and the text says the settings are unknown) and `needs`, with each missing value's description and link.

  New `beachside profile ls | show | use | rm` commands list profiles, explain where each setting comes from without revealing credentials, change the default and remove profiles. `profile show` reports `ready` (true, false, or null when the adapter declares no setup) and what the profile still `needs`. `use` and `rm` rewrite `beachside.json` atomically under a lock, keeping its file mode. `profile rm` refuses while stored sandboxes, snapshots or images use the profile, unless `--force`.

  `beachside.json` has a published JSON Schema (https://beachside.run/schema/beachside.json, also printed by `beachside schema config`), and the file accepts a `$schema` key so editors can complete and check it. The schema requires each profile to name a `provider` or a `module`.

  `beachside doctor` now checks that the provider accepts the credentials with one read of its sandbox listing. A rejected key exits 5 (`UNAUTHENTICATED` or `FORBIDDEN`) with the profile name and where to get a new key, here and on any command that connects, instead of an internal error with an unknown outcome.

  `beachside providers` no longer marks boxd and Freestyle experimental, and lists providers in the docs' order.

- Updated dependencies [[`8652541`](https://github.com/pandemicsyn/beachside/commit/86525413252c43b170eb5e086b5f859713aa2ca9), [`6c5d263`](https://github.com/pandemicsyn/beachside/commit/6c5d2632ef0d8a6c02d35fcd826112822b4768f6)]:
  - @beachside/adapter@0.15.0

## 0.14.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.14.0

## 0.13.0

### Minor Changes

- [#197](https://github.com/pandemicsyn/beachside/pull/197) [`3ab2e60`](https://github.com/pandemicsyn/beachside/commit/3ab2e6044ff20ed4c672c6ab208ba5dba940d6d6) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd moves to `@boxd-sh/sdk` 0.3.0 and gains blocked egress, labels and regions. `network` now defaults to `blocked`, which sets the machine's native egress allowlist to `none` before Beachside hands it out; set `network: "internet"` (or `BOXD_NETWORK=internet` in the CLI) for open egress. `create({ labels })` and `restore({ labels })` set boxd machine labels, and `sandboxes.list()` returns them. A new `region` setting (`BOXD_REGION` in the CLI) sends machine, disk and snapshot calls to that boxd region.

- [#201](https://github.com/pandemicsyn/beachside/pull/201) [`99d3d14`](https://github.com/pandemicsyn/beachside/commit/99d3d14b69fe39fed598d2470a6d0a78bb382d17) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd egress allowlists: `network: { allow: [...] }` takes up to 256 host names, `*.` wildcards and public IPv4 addresses or ranges, through boxd's native egress allowlist. Restores now carry their egress in the machine spec, so `blocked` or the allowlist is in force from first boot, and creates, restores and forks write their expiry together with the machine. A list boxd refuses leaves the machine reaching nothing.

- [#198](https://github.com/pandemicsyn/beachside/pull/198) [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `box.fork()`, `box.submitFork()` and `box.checkFork()`. A fork copies a running sandbox with the provider's native fork; adapters without one reject with `UNSUPPORTED`, and Beachside never emulates a fork with a snapshot and restore. `capabilities().fork` reports what a fork keeps, how the source is interrupted, whether processes resume and whether the fork's lifecycle is independent. boxd, E2B and Archil fork natively with memory and running processes. Adapters declare a fork with the new `sandboxFork` session hook; uncertain forks recover through operation kind `sandbox_fork`.

### Patch Changes

- [#203](https://github.com/pandemicsyn/beachside/pull/203) [`c22ed44`](https://github.com/pandemicsyn/beachside/commit/c22ed4489cc61e2e83037e2dda53395a7437381b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd is now a supported provider: it is out of experimental in the docs and is the landing page's default provider.

  File operations on an image without Python 3 now fail with a clear UNSUPPORTED error instead of an unknown outcome.

  `makeDirectory` on an existing file now rejects with INVALID_ARGUMENT and no effect, recursive or not, instead of an unknown outcome.

  Destroying a machine with writable disks now flushes and freezes them first, so the next machine can mount them (read-only mounts used to fail after an unclean stop). The docs explain that boxd ends background processes with the command that started them.

  Commands, file calls and processes on a suspended machine now fail with UNAVAILABLE instead of silently waking it, and `readDirectory()` reports symlinks exactly when the image has Python.

  File streams move 1 MiB pieces through boxd's native upload and download instead of 64 KiB through command output.

- Updated dependencies [[`f95dce3`](https://github.com/pandemicsyn/beachside/commit/f95dce3c58353ed8ea14b23c5205f1619e4e374b), [`9e3ab39`](https://github.com/pandemicsyn/beachside/commit/9e3ab396c38a718c9f26693073d6b6c93ad80972), [`f89fde4`](https://github.com/pandemicsyn/beachside/commit/f89fde43eb1e548fad65c5da7b8e2c9328b62383)]:
  - @beachside/adapter@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.12.0

## 0.11.0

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

### Patch Changes

- [#169](https://github.com/pandemicsyn/beachside/pull/169) [`1c36875`](https://github.com/pandemicsyn/beachside/commit/1c36875a06d48c7aa7799fa61151a03c122e4c36) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Writing to a path whose folder does not exist yet now creates the missing folders on Daytona, boxd and Vercel, as E2B and Modal already did for writes. This covers `writeFile`, `writeFileStream` and `copyFile`, and E2B `copyFile` now creates them too.

  Daytona no longer leaves `.beachside-exec-*` and `.beachside-write-*` folders in `/tmp` after commands and writes succeed. E2B also removes its command capture files and write stages once an interrupted operation is recovered.

- Updated dependencies [[`d137e90`](https://github.com/pandemicsyn/beachside/commit/d137e90e8f7bc271713c8b0776605bf4996196c2)]:
  - @beachside/adapter@0.9.0

## 0.8.0

### Minor Changes

- [#142](https://github.com/pandemicsyn/beachside/pull/142) [`228abf4`](https://github.com/pandemicsyn/beachside/commit/228abf40cdc0cc8b04ff42534fd178c38ca9bd54) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd accepts `snapshots: { preserve }` and `lifecycle: { suspension: { preserve } }` in setup. boxd snapshots and pauses always keep memory, so `Preserve.FILESYSTEM_AND_MEMORY` is accepted and `Preserve.FILESYSTEM` fails with `UNSUPPORTED` at connect, before any provider call.

- [#131](https://github.com/pandemicsyn/beachside/pull/131) [`3064a65`](https://github.com/pandemicsyn/beachside/commit/3064a65037c6616179c94ff1b2138bfbf5cfd11e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - boxd now supports snapshots: `box.snapshot()` captures memory and disk with a brief pause while the machine keeps running, `snapshot.restore()` resumes the captured processes in a new machine, and snapshots can be inspected, listed and deleted. Each capture gets its own boxd snapshot name and the reference pins the captured version, so a snapshot saved again outside Beachside fails with `CONFLICT` instead of restoring or deleting a different version. Machines with mounted disks cannot be captured, and restores keep the captured size and attach no disks.

- [#139](https://github.com/pandemicsyn/beachside/pull/139) [`72898a9`](https://github.com/pandemicsyn/beachside/commit/72898a9aab15e4f9b517b60c0cef4f64dbe1eb58) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Stream command output on boxd. `box.processes.start({ output: { mode: "stream" } })` now delivers stdout and stderr as the command writes them, as text or exact bytes (`format: "bytes"`), and `box.exec(input, { onOutput })` streams while returning the usual bounded capture. `terminate()` cancels the native exec call, which kills the command's process group. Incremental stdin, terminals, other signals, status checks and process reopening are not supported.

- [#152](https://github.com/pandemicsyn/beachside/pull/152) [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `sandboxes.list()` items now carry `labels` (the labels set at create, without adapter markers; `null` where the provider keeps none) and `createdAt` (the provider's creation time, or `null`). Daytona, E2B, Vercel and Modal report labels; Daytona, E2B (start time), Vercel, boxd and Runloop report creation time. Adapters add them with the new `listedLabels` and `listedTime` helpers. The CLI's `ls --remote` shows both, and the new `beachside gc --label k=v [--older-than 2h] [--dry-run]` destroys provider-listed sandboxes whose labels match, such as those a killed CI job left behind, and drops their store records. Durations also accept days, like `1d`.

- [#146](https://github.com/pandemicsyn/beachside/pull/146) [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Set the sandbox lifetime the same way everywhere. Every adapter now takes `lifecycle: { lifetimeSeconds }` in setup, defaulting to 900 seconds; E2B, Vercel and Modal `timeoutSeconds`, Daytona `ttlMinutes` and boxd's top-level `lifetimeSeconds` still work but are deprecated. `create({ lifecycle: { lifetimeSeconds } })` overrides it for one sandbox, and `capabilities().lifetime` reports the accepted range. The CLI adds `create --ttl` and `run --ttl`.

- [#156](https://github.com/pandemicsyn/beachside/pull/156) [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Rename the project to Beachside. Packages are `beachside` and `@beachside/*`; the exports are `Beachside`, `BeachsideClient`, `DirectBeachsideClient` and `BeachsideError`; list coverage `"sandbar-managed"` is now `"managed"`; telemetry spans and attributes use `beachside.*`. The CLI command is `beachside`, with settings in `~/.config/beachside/beachside.json` and `BEACHSIDE_*` environment variables. Labels, metadata and names written onto provider resources now use the `beachside` prefix, so resources created by earlier releases are no longer recognized.

- [#150](https://github.com/pandemicsyn/beachside/pull/150) [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `snapshot.restore()` takes the create options `env`, `labels` and `lifecycle: { lifetimeSeconds }`. Adapters declare which they apply in `snapshotRestore.options` (shown in `capabilities().snapshots.restore`); anything else rejects before allocation. The CLI now accepts `--env`, `--label` and `--ttl` with `--snapshot`.

### Patch Changes

- Updated dependencies [[`29f6896`](https://github.com/pandemicsyn/beachside/commit/29f689625b95d054f6c291cf60f34f8c97a53484), [`f9a0bb7`](https://github.com/pandemicsyn/beachside/commit/f9a0bb737f748b4114672fd070a4bf995e27248d), [`e513d9a`](https://github.com/pandemicsyn/beachside/commit/e513d9a81fdd57f62d85bc027e9a9db3e91b9883), [`47f5b61`](https://github.com/pandemicsyn/beachside/commit/47f5b617a4749bf94c7c6dee2686fc90aa487c8b), [`e566711`](https://github.com/pandemicsyn/beachside/commit/e56671186220a2c0345bdd8f9540af0de8b7d69e), [`4a074ab`](https://github.com/pandemicsyn/beachside/commit/4a074ab86d513b4b923a387692479f9011f0ba0e)]:
  - @beachside/adapter@0.8.0

## 0.7.0

### Minor Changes

- [#122](https://github.com/pandemicsyn/sandbar/pull/122) [`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Accept `resources: { vcpus, memoryMiB }` minimums and report the real size on inspect. boxd, Vercel and Boat pick their smallest native size that meets them and reject at connect, before any provider request, when none does; the old `size`, `vcpus` and `machine` keys stay as deprecated aliases. Daytona and E2B build OCI snapshots and templates at that size and reject a prepared snapshot or template that is smaller or does not report its size, including E2B's `base` template.

### Patch Changes

- Updated dependencies [[`43d2993`](https://github.com/pandemicsyn/sandbar/commit/43d2993dde9e28bfe068f6264670cccef5553daf)]:
  - @sandbar-sdk/adapter@0.7.0

## 0.6.0

### Minor Changes

- [#118](https://github.com/pandemicsyn/sandbar/pull/118) [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add `sandboxes.list({ cursor?, limit? })`: a bounded page of sandboxes with `id`, `state` and a `reference` that `sandboxes.get()` reopens, plus `coverage` (`provider-scope` or `sandbar-managed`), matching `snapshots.list()` and `volumes.list()`. Adapters implement the optional `sandboxList` hook and return `reference: null` when native evidence cannot verify identity; listed references never claim ownership, generation or creation receipts the provider does not show. Daytona and E2B list Sandbar-created sandboxes with `verified-created` references; boxd and Vercel list with `unknown` ownership. `operations.inventory()` is unchanged and is derived from `sandboxList` when an adapter only implements the new hook.

### Patch Changes

- Updated dependencies [[`22e06ed`](https://github.com/pandemicsyn/sandbar/commit/22e06ed1fc0275fd68fd959ea4ece091f4bed180), [`7fc61f8`](https://github.com/pandemicsyn/sandbar/commit/7fc61f8a36bd7ec7973546d630d4b567bb0cfdbc), [`3a8c047`](https://github.com/pandemicsyn/sandbar/commit/3a8c04763ad7804f689c00f355683e235bc00206)]:
  - @sandbar-sdk/adapter@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies []:
  - @sandbar-sdk/adapter@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [[`3a0e3df`](https://github.com/pandemicsyn/sandbar/commit/3a0e3dff3b5c5ec55955efe0da4497cf7b7efcbb)]:
  - @sandbar-sdk/adapter@0.4.0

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

### Patch Changes

- [#108](https://github.com/pandemicsyn/sandbar/pull/108) [`a69d232`](https://github.com/pandemicsyn/sandbar/commit/a69d23232cf7afa7b6ae3ba24b8c0f4bc6580648) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - When a provider refuses to create a sandbox (quota, permission, invalid request, rate limit), `create()` now rejects with a matching error code such as `FORBIDDEN` or `CAPACITY` and includes the provider's own reason, instead of reporting an unknown outcome. Server errors, lost responses and refusals after an image was already built still report an unknown outcome.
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

- [#94](https://github.com/pandemicsyn/sandbar/pull/94) [`47f09ab`](https://github.com/pandemicsyn/sandbar/commit/47f09abdc95d83b37f38e07e1b9b78e442fd29d8) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Publish the experimental boxd adapter as `@sandbar-sdk/boxd`, released in lockstep with the core packages.

### Patch Changes

- Updated dependencies [[`3906f76`](https://github.com/pandemicsyn/sandbar/commit/3906f76c6bb7457de304e98080671b45d806f9ca), [`65634f9`](https://github.com/pandemicsyn/sandbar/commit/65634f9c53f37bc2b323fce407e82f19b4b94515), [`790c4c2`](https://github.com/pandemicsyn/sandbar/commit/790c4c27fc17f7c2b61c74d573f53978a3b0a033), [`16fc203`](https://github.com/pandemicsyn/sandbar/commit/16fc203ae5257a863b05047aa3ec9f2e592a06ed), [`5445543`](https://github.com/pandemicsyn/sandbar/commit/544554308f470b182fae3251598efd68ea0cd167), [`b15d608`](https://github.com/pandemicsyn/sandbar/commit/b15d608453f778931c71392eeddc2157ca047899), [`4a12126`](https://github.com/pandemicsyn/sandbar/commit/4a121264418ad392cce92aae23fc6ebec62fa50b), [`2f9c95d`](https://github.com/pandemicsyn/sandbar/commit/2f9c95de558d420e82d42206907e6e4a32c588c3), [`cd89f31`](https://github.com/pandemicsyn/sandbar/commit/cd89f3192a4abe3f67614f362117050603ecac91), [`5756306`](https://github.com/pandemicsyn/sandbar/commit/57563060068f1b24e7b33ed3808cd0182ff02a15), [`cbace3f`](https://github.com/pandemicsyn/sandbar/commit/cbace3f34e46fe4d84a3379e463f7ab4812212e3), [`13a76ba`](https://github.com/pandemicsyn/sandbar/commit/13a76ba98c6f6cb8b5dec9f077df4642859a5b2c), [`c953d6c`](https://github.com/pandemicsyn/sandbar/commit/c953d6c43c331a4fb12901a7735159c3c425b750), [`18d7c85`](https://github.com/pandemicsyn/sandbar/commit/18d7c85ef91ad1bf4de730f86bcac1d08ccdb211), [`e0582ad`](https://github.com/pandemicsyn/sandbar/commit/e0582ad885a379961b7029c62d1054f8ddfd5e04), [`995a9c1`](https://github.com/pandemicsyn/sandbar/commit/995a9c16e5419527b9d88f55bc4ab4240034c7d7), [`7d7e381`](https://github.com/pandemicsyn/sandbar/commit/7d7e381f2f4203e7a3846cf560987275b0158d78), [`e3ea55e`](https://github.com/pandemicsyn/sandbar/commit/e3ea55e6a2696bca8a6baaf24cc5247849e5bdec), [`d186cea`](https://github.com/pandemicsyn/sandbar/commit/d186ceac2ae70665b62de73c2582c3ac05b8f3cb), [`09c4916`](https://github.com/pandemicsyn/sandbar/commit/09c491600294ccfde4a48fc8211221d9c591cf34), [`a9d59b0`](https://github.com/pandemicsyn/sandbar/commit/a9d59b0a4e3d14fa5fbbb6bd5d78dfc7322187b9), [`efb6ed7`](https://github.com/pandemicsyn/sandbar/commit/efb6ed7c479bc0a5f60150188064f1eda6f338fd)]:
  - @sandbar-sdk/adapter@0.1.0
