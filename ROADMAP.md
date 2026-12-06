# Beachside roadmap

Updated December 5, 2026, at version 0.25.0. This is the only work queue. Contracts live in [specs](specs/README.md), public usage lives in [the docs](apps/docs/README.md), and live test results live on the [provider support page](apps/docs/src/content/docs/docs/providers/support.md). A merged feature and a live pass are separate facts. Releases through 0.25.0 are in the package changelogs. Pull requests #317, #318 and #320 are on main after that version and are not in a changelog entry yet.

## In progress

| Work                                       | Where it stands                                                                                                                                                                                                                                                                    | Tracking      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| **pi extension** (`@beachside/pi`)         | Not merged. PR #176 is still open: pi's built-in tools run in one Beachside sandbox per session, chosen by a CLI profile.                                                                                                                                                          | #162, PR #176 |
| **pi branch sync**                         | A GitHub branch per pi session. Starts after the v1 extension lands.                                                                                                                                                                                                               | #163          |
| **Orca**                                   | `--with orca` is still refused. Per-workspace recipes (`beachside orca create\|suspend\|resume\|destroy`) and an Orca plugin are not in the tree. Rex and herdr shipped; see [Shipped](#shipped).                                                                                  | #165, #166    |
| **OpenCode 2 example**                     | PR #155 is still open. The examples on main run OpenCode 1.18.35 on Daytona and E2B.                                                                                                                                                                                               | PR #155       |
| **Agent37 adapter** (`@beachside/agent37`) | Being built to replace Runloop, which is winding down. No `@beachside/agent37` package is in the tree yet. The implementation brief (December 4, 2026) recommends a separately installed REST adapter for Agent37 Cloud's Sandbox API v1, experimental until it passes a live run. | #319          |

## Next

- **Add-on follow-ups:** `attach` with keep-alive, `renew`, minting one Tailscale key per sandbox from an OAuth client, and hooks that bring servers back after resume and clear tailnet and pairing state before a snapshot. `--with rex|herdr` has shipped (#184); these follow-ups are not in the changelogs. There is still no `beachside ssh` command. The SDK's `box.sshTarget()` shipped separately (#257).
- **Protected previews everywhere:** boxd and Freestyle have no built-in token check on preview URLs (boxd only offers a browser-only bot check; Freestyle needs an authorizer you host for its forward auth), so `preview.access: "protected"` is refused there today. Options to support it from adapter setup: inject a small token-checking auth proxy in the sandbox and route the preview to it (returns the token as a header, same on every provider); expose the port through an ngrok tunnel; or serve it only on a Tailscale tailnet, reusing the add-on Tailscale plumbing. Design only.
- **Live tests for experimental adapters:** Vercel Sandbox, Boat, Runloop, exe.dev and Modal have no completed live qualification. See [qualification gaps](#qualification-gaps). Runloop is winding down; Agent37 is the replacement (#319).
- **Rebrand cleanup:** deprecate the old `@sandbar-sdk/*` npm packages and redirect the old docs domain.

## Shipped

### Rename and releases

- The project is now **Beachside**: npm `beachside` and `@beachside/*`, CLI `beachside`, docs at [beachside.run](https://beachside.run) (#156, #157). It was a clean break with no compatibility layer for old names. 0.8.0 was the first release under the new name.
- Version PRs and tag-on-merge releases are automated (#105, #119). Every package releases together. Package links point at github.com/beachside-compute/beachside (#236, 0.16.1).

### Providers

Supported, and live-tested, on the [support matrix](apps/docs/src/content/docs/docs/providers/support.md): boxd, Freestyle, Daytona, E2B, Archil and Upstash Box.

- **Archil** (`@beachside/archil`) shipped as an adapter in 0.12.0 (#190) and became supported in 0.19.0 (#256) after a Free-plan live qualification. The matrix records 11 features, last run November 19, 2026.
- **Upstash Box** (`@beachside/upstash-box`) shipped in 0.19.0 (#253). The matrix records it supported, 12 features, last run November 19, 2026, including ephemeral and regular boxes. Strict blocked egress is unavailable.
- **exe.dev** (`@beachside/exe-dev`) shipped in 0.14.0 (#204) and is still experimental. It was checked by hand; the qualification suite passed streaming and termination and has not finished the sandbox workflow.

Experimental, with no completed live qualification: Vercel Sandbox, Boat, Runloop, exe.dev and Modal. Runloop is winding down. Vercel Sandbox, Boat and Modal have not been tested against the live service; exe.dev was checked by hand, and its qualification run has not finished the sandbox workflow.

- **Setup is the same everywhere:** `Beachside.connect({ adapter, credentials, config })`, plus an optional factory per package (#159). From 0.19.0, `config` can be left out when every field is optional (#254).
- **Portable options:** one network vocabulary (#109), `resources: { vcpus, memoryMiB }` (#122), one lifetime key and `--ttl` (#146), working defaults that match provider limits (#110), and clean create rejections with the provider's reason (#108).
- **Snapshots:** `Preserve.FILESYSTEM` and `Preserve.FILESYSTEM_AND_MEMORY`, expiry where the provider has it, and a shared snapshot suite (#136, #148), on Daytona (#134, #171), E2B, boxd (#131, #142), Modal (#132, #143), Boat (#147) and Freestyle (#174). Restore takes env, labels and lifetime like create (#150).
- **Streaming output** on every adapter (#139, #141, #144, #145).
- **Egress allowlists:** `network: { allow: [...] }` on Daytona, E2B, Vercel, Modal, Runloop, Freestyle (IPv4 ranges) and Archil, plus `internet` on Modal (#194).
- **Internet by default** (0.15.0, #212): boxd, E2B, Vercel, Modal, Runloop, Freestyle and Archil default to `network: "internet"` instead of `blocked`. Daytona keeps `daytona-default`.
- **Native fork:** `box.fork()` and `checkFork()` on boxd, Archil (#198) and E2B (#199); no snapshot-and-restore fallback.
- **Previews:** E2B protected previews on SDK 2.63 (#193); Daytona public signed links, Modal tunnels and Boat host ports (#196).
- **Provider-native SSH** (0.19.0, #257): `box.sshTarget()` on boxd, Daytona, Upstash Box, Freestyle, exe.dev, Boat and Runloop. Adapters without the hook report `unsupported`.
- **Provider catch-up:** Runloop labels through Devbox metadata (#195); boxd on SDK 0.3.0 with blocked egress, labels and regions (#197), and egress allowlists (#201).
- **boxd is supported:** out of experimental and the landing page's default provider (#203).
- **Freestyle is supported** (#205).
- **Files:** no SDK or CLI size limits; large transfers stream (#164). Missing parent folders are created and no temp files are left behind (#169). E2B writes into `/tmp` work (#167, #170).

### CLI

- An agent-first `beachside` CLI: create, ls, exec, run, cp, rm, doctor, `--json` and clear exit codes (#113, #114).
- Live streaming of `exec`, `sh` and `run` output (#133, #140), `cp -r` both ways and `run --push` (#137), adapters loaded at run time with `adapter add|ls|rm` (#135), sandbox listing, create-time env and `image build` (#114, #118), snapshots and `--snapshot` (#149), labels, creation time and `gc` (#152).
- **CI runners:** `--retry`, a `setup-beachside` action and a [Run CI jobs guide](apps/docs/src/content/docs/docs/cli/ci.md) (#151), plus an on-demand Live CI workflow that runs a real CI job in sandboxes (#154).
- **Rex and herdr:** `create --with rex|herdr` shipped in 0.11.0 (#184). herdr targets herdr-core (#225, 0.16.0). `create --with rex` saves a `rex hosts` label when a local Rex CLI is available (#247, 0.18.0). Program status, upload progress and the [Remote workspace with Rex guide](apps/docs/src/content/docs/docs/cli/rex.md) (#161, #168, #172).
- **Setup scripts and caches** (0.11.0, #187): `--setup`, `--startup`, named setups in `beachside.json`, `beachside setup`, and setup caches (`--cache`, `setup cache`). `--with` installs its servers through the same engine.
- **Profiles and init:** adapters declare `setup`, and the CLI reads it (#211, 0.15.0), including `beachside profile` and `beachside doctor` credential checks. `beachside init` is a guided setup in a terminal and a flag command everywhere else (#226, 0.16.0). Keys stay in `beachside.json` by default (#240, 0.17.0).
- **Agent skill:** `beachside skill setup` installs a small stub that points at the installed CLI's skill, with a full install, update and remove lifecycle (#177).
- **Telemetry** (0.15.0, #214): basic command usage in PostHog, off in CI unless enabled. SDK and provider packages do not send it. Error text redacts resolved credentials (#269, 0.21.0).
- **Credential broker** (0.20.0, #265): `beachside broker` and `create --grant`. Canary tokens and alert destinations (#292, 0.22.1). Signed in to Beachside Cloud, `--grant` can use the org's hosted broker (#308, 0.23.0).
- **beachbar** (0.22.0): `beachside board` and `create --board` (#274, #278).
- **Beachside Cloud:** `login`, `logout`, `whoami` and `org` (#302); fleet reporting (#304); register-before-create sync, pending updates, `beachside sync` and `beachside archive` (#305, 0.23.0); a short-lived local record cache (#310); `BEACHSIDE_TOKEN` for CI (#312, 0.24.0); GitHub Actions OIDC (#315, 0.24.0); size, region, `suspend` and `resume` reported for cost estimates (#316, 0.25.0).
- **Org config, after 0.25.0:** org profiles with an offline cache, personal credentials and version pinning (#317); env sets, merged broker grants and secret-safe setup-cache builds (#318); git-root `cache.files` and a best-effort cache-hit touch (#320).

### SDK foundation

Snapshots and volumes, partial outcomes and persisted identities, cleanup policy and owned scopes (#88), creation defaults, reopen and inspect, lifetime renewal, native suspend and resume, file, text and directory APIs ([filesystem DX](specs/filesystem-dx.md), #74, #75), HTTP previews, sustained text and byte processes, finite and incremental stdin ([stdin](specs/process-stdin.md), #71), signals, terminals, process reopening and diagnostics ([process I/O](specs/process-io-dx.md), #76 to #80), complete captured output (#86), bounded waits (#87, #89) and tracing. Two runnable [OpenCode examples](examples/README.md) passed live on Daytona and E2B (#83).

Since 0.10.0 the SDK also has setup and startup on create, `with` and restore, plus snapshot labels (#187, 0.11.0); opt-in credential-broker grants on create (`grant:`, `box.grant()`, `box.renewGrant()`, #246 and #265, 0.20.0); OpenTelemetry metrics (`beachside.operation.duration` and the related instruments, #267, 0.21.0); and Beachside Cloud register-first sync when `BEACHSIDE_TOKEN` or `cloud.token` is set (#305, 0.23.0).

### Docs and site

The landing page and docs are one site, open to crawlers with a generated sitemap (#130). It has a streamlined providers section (#127), a [Write an adapter guide](apps/docs/src/content/docs/docs/guides/write-an-adapter.md) that starts with the `add-provider` skill (#128), and a CLI spotlight (#123). Provider listings follow the support matrix (#324): Archil and Upstash Box are supported; Vercel Sandbox, Boat, Runloop, exe.dev and Modal are experimental; Runloop is marked winding down.

## Qualification gaps

Use the existing [Bun integration suites](packages/sdk-qualification/provider-qualification/README.md). Paid live runs need a concrete, bounded plan and explicit approval.

| Priority | Remaining work                          | Completion condition                                                                                                                                                                                  |
| -------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1        | Experimental adapters                   | Vercel Sandbox, Boat, Runloop, exe.dev and Modal have no completed live qualification. Run each provider's maintained profile. Runloop is winding down.                                               |
| 2        | Finite exec input                       | `execution-stdin` has not run live. Qualify bytes, EOF, output and cleanup for each claimed provider configuration.                                                                                   |
| 3        | Configured creation and private ingress | Run the configured-creation scenario. Qualify E2B private-default ingress denial, including restore where claimed.                                                                                    |
| 4        | E2B network isolation                   | At `431cdaa`, blocked compute still reached `1.1.1.1:443` directly. Investigate provider and configuration evidence before rerunning. Do not claim isolation or silently change the requested policy. |
| 5        | Historical E2B volume uncertainty       | Keep the unresolved creator receipts until native evidence resolves them. A later successful cleanup does not clear an older uncertain creation.                                                      |

Daytona and E2B live passes on the support matrix date from October 9, 2026. Archil and Upstash Box last ran November 19, 2026. Snapshot, streaming and file changes since a provider's last full run have deterministic coverage, and several were checked live by hand, but the maintained suites have not been rerun on Daytona or E2B.

## Follow-ups that need a concrete use case

- **Storage:** mounted capture, memory-plus-volume restore, mounted suspension, dynamic attachment, forks with mounts, and stronger durability or locking guarantees.
- **Process and access:** durable remote transcript replay, verified remote runtime enforcement and descendant termination.
- **Timeouts:** portable remote termination at an exec deadline needs stronger native evidence and its own contract.
- **Observability:** structured events. Tracing, metrics, diagnostics and the Sentry and Datadog recipes ship today.
- **Release compatibility:** remove the deprecated empty-object restore-mount alias after its documented window ([migration rules](specs/storage-composition.md#compatibility-and-migration)).

## Provider candidates

Tensorlake (#45), Cloudflare Sandboxes (#44), Prime Intellect (#43) and Isorun (#46) are candidates, not scheduled work. Agent37 is not in that list: its adapter is [in progress](#in-progress) (#319) as the replacement for Runloop. Pick any other adapter after a usability review: can an application create, run, move files, reopen, handle partial outcomes and clean up with clear ownership on it? A new adapter must cover everything its provider supports when it lands.

Accounting and a management UI are not in the changelogs, and Rust is not planned. Beachside Cloud's login, fleet reporting and hosted broker are the control-plane pieces that have shipped (#302, #304, #305, #308). Completed plans live in Git history; don't start parallel backlogs.
