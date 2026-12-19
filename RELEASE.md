# Releasing Beachside packages

`@beachside/adapter`, `beachside`, `@beachside/daytona`, `@beachside/e2b`, `@beachside/boxd`, `@beachside/boat`, `@beachside/freestyle`, `@beachside/archil`, `@beachside/exe-dev`, `@beachside/upstash-box`, `@beachside/render`, `@beachside/modal`, `@beachside/vercel`, and `@beachside/cli` are versioned and released independently with Changesets. Each release gets its own `<name>@<version>` Git tag (for example `@beachside/cli@0.27.0` or `beachside@0.26.1`) and a matching per-package GitHub Release composed from that package's `## <version>` section in `<package>/CHANGELOG.md`.

Changesets uses `"fixed": []` with `"updateInternalDependencies": "patch"`, so only changed packages and their runtime dependents receive version bumps: a `@beachside/cli`-only or single-provider changeset touches no other packages; a `beachside` bump cascades to `@beachside/cli`; an `@beachside/adapter` bump cascades to `beachside`, all provider adapters, and `@beachside/cli`. Private apps, SPI, fake-provider and internal packages remain unpublished. Official and experimental adapters in `scripts/release-packages.json` are public release packages.

Historical lockstep releases up through `v0.26.0` used a single `v<version>` Git tag. A package at `<version>` is treated as already released if either `<name>@<version>` or a historical `v<version>` tag exists, so unchanged packages at `0.26.0` are not re-tagged or re-published after switching to independent releases.

## Contributor flow

1. Run `bun run changeset` for each public package change. Choose a patch, minor, or major bump and write a short human-readable summary. A prerelease requires an explicit Changesets pre-mode setup and a `next` npm channel; never promote a prerelease to `latest`.
2. Merge the feature PR with its changeset. Every push to `main` that changes `.changeset/**` runs **Prepare package versions**, which opens or updates the `chore: version packages` PR (branch `changeset-release/main`) with updated package versions, changelogs and `bun.lock`. The lock refresh changes only workspace version fields and verifies a frozen install; it rejects any external resolution or integrity drift.
3. Review the version PR like any other change. PRs opened by the workflow token do not trigger CI; the release qualification below repeats every check before anything publishes.

## Operator flow

1. Merge the version PR. The push to `main` changes package versions, so **Release npm packages** starts automatically. Its plan job scans `scripts/release-packages.json` and selects every package whose `<name>@<version>` tag (and historical `v<version>` tag) does not exist yet, as well as any package tagged on the current commit whose GitHub Release has not yet been created; other `package.json` changes are skipped.
2. The qualification job builds, runs the packed Node/Bun consumers, packs all 14 workspace tarballs and installs them with npm, pnpm and Bun in isolated strict TypeScript consumers. It skips lint, format, typecheck, tests, tracing and docs checks when CI passed in full on the same tree (normally the version PR's own CI run), and runs them otherwise. The release rehearsal runs in CI whenever the release tooling changes, not on every release.
3. Approve the `npm` environment when the publish job waits. It creates each planned `<name>@<version>` tag on the qualified commit, then publishes only the planned packages in topological dependency order (`@beachside/adapter` before `beachside` and provider adapters, `beachside` before `@beachside/cli`) over OIDC and waits once for the registry to show them. It compares its commit, tarball hashes, target release list and per-package notes hashes with the qualification artifact and stops if they differ. `latest` is used for stable versions and `next` for prereleases (resolved per package when `npm_tag=auto`). A rerun skips packages whose existing tarball integrity and dist-tag match exactly and completes the rest; published versions cannot be rolled back. Per-package GitHub Releases are created only after all planned packages verify on npm.

Manual runs check out the ref they run on:

- Qualify any branch without publishing: `gh workflow run release-npm.yml --ref main -f dry_run=true`
- Re-run or resume an existing package release tag: `gh workflow run release-npm.yml --ref @beachside/cli@<version> -f dry_run=false`

## One-time setup before a real release

- Confirm ownership and availability of every public npm package name. The 15 public packages in `scripts/release-packages.json` are `@beachside/adapter`, `beachside`, `@beachside/daytona`, `@beachside/e2b`, `@beachside/boxd`, `@beachside/boat`, `@beachside/freestyle`, `@beachside/archil`, `@beachside/exe-dev`, `@beachside/upstash-box`, `@beachside/render`, `@beachside/modal`, `@beachside/vercel`, `@beachside/cli`, and `@beachside/pi-otel`. Confirm npm ownership of each name before publication; registry E404 does not prove ownership. Public packages have `private: false`, Apache-2.0 licensing and exact repository metadata. Keep internal SPI, fake-provider and app workspaces private. Update `scripts/release-packages.json` if the distributable graph changes; choose an initial version for newly added packages that does not collide with an existing historical `v<version>` tag (for example `0.0.0` with a patch changeset for `0.0.1`, or `0.27.0`+).
- Create a protected GitHub `npm` environment with required reviewers and restrict it to `main` and approved `<name>@<version>` release tags (`@beachside/*@*`, `beachside@*`). Enable Actions to write contents for version preparation; branch protection and the required independent review still apply to the version PR.
- Configure an npm trusted publisher for **each** public package: GitHub owner `beachside-compute`, repository `beachside`, workflow filename `release-npm.yml`, environment `npm`, with direct `npm publish` allowed. GitHub-hosted runners, npm CLI 11.5.1+ and Node 22.14+ are required. OIDC requires `id-token: write`; this workflow supplies it. No account credentials are stored in this repository.
- Verify npm organization/scope rights and GitHub environment settings separately. This setup task does not publish packages or create a release.

### npm bootstrap

`npm trust` only accepts packages that already exist, so the package owner runs `bun run release:bootstrap` once from a local checkout with npm 11.15+ and account 2FA enabled. Placeholders are `0.0.0` packages containing only a README, LICENSE and manifest; Changesets never produces `0.0.0`, so they cannot collide with a real release.

1. `bun run release:bootstrap` (or `plan`) reports registry state and packs placeholders without publishing.
2. `npm login` as a member of the `beachside` npm organization with publish rights, then `bun run release:bootstrap publish` publishes a placeholder for each package in `scripts/release-packages.json` that is not yet on the registry. It stops if an existing package is not owned by the logged-in account and skips packages the account already owns. npm prompts for 2FA. A brand-new package may be staged instead of going live: npm shows a public `0.0.0-stage` placeholder and holds `0.0.0` under **Staged Packages** on npmjs.com until an owner approves it there (or with `npm stage approve <stage-id>`). Approve each one before the trust step.
3. `bun run release:bootstrap trust` runs `npm trust github` for each package with the settings above. Pass package names (for example `trust @beachside/e2b`) to configure only those. npm prompts for 2FA once; choose the option to skip 2FA for the next five minutes. A package holds one trust configuration, so a failed rerun means checking `npm trust list <package>` and revoking a wrong entry before creating it again.
4. On npmjs.com, set each package's **Publishing access** to require two-factor authentication and disallow tokens. Trusted publishing is unaffected.
5. Create the protected GitHub `npm` environment described above before the first real release. A workflow referencing a missing environment creates it without protection.

To bootstrap a single package, pass its name to `plan`, `publish` and `trust` (for example, `bun run release:bootstrap plan @beachside/pi-otel`). Automatic releases skip the reserved version `0.0.0` until Changesets assigns a release version.

Placeholders hold `latest` until the first stable release; a prerelease on `next` leaves `latest` on `0.0.0`. Later packages added to `scripts/release-packages.json` follow the same steps before the version PR that first releases them is merged. The publish job checks this first for every planned package: if any planned package is not on npm yet it stops before publishing anything. After bootstrapping, rerun the failed publish job.

### After moving the repository

npm checks a trusted publish against the GitHub owner and repository it was configured with, and npm provenance checks each package's `repository.url` against the repository that ran the workflow. Moving the repository breaks both: publish fails with `E404 Not Found - PUT https://registry.npmjs.org/@beachside%2fadapter`. To recover:

1. Update `repository` in `scripts/npm-bootstrap.mjs`, the `repository` and `bugs` URLs in every public `package.json`, and the URL checked by `scripts/release.mjs`, then merge with a patch changeset for each affected package. Tags cut before the move still carry the old URLs, so release the next version rather than rerunning those tags.
2. `npm login`, then run `bun run release:bootstrap retrust`. For each package it lists the trust entries, revokes any that do not match this repository, workflow and environment, and creates the new one; a package that already matches is skipped, so a rerun after a failure is safe. npm asks for 2FA along the way. By hand, the same is `npm trust list <package>`, `npm trust revoke <package> --id=<id>` and `bun run release:bootstrap trust <package>`.
3. Merge the version PR.

## Reproducible local qualification

Run `bun run release:fixture` after building packages. It uses temporary package versions and a fake registry; it never contacts npm to publish. The fixture checks historical `v<version>` cutover, CLI-only and single-provider independent bumps, cascading `@beachside/adapter` bumps in topological order, independent prerelease bumps, frozen lock consistency, all three installers with mixed package versions, strict types, packed Node/Bun consumers, rejected external lock drift, a partial publish retry, an exact rerun, tag-triggered manual rerun, and conflicting existing registry or GitHub release states.

## Intended installs after publication

Install core plus the selected official adapter: `npm install beachside @beachside/daytona` or `npm install beachside @beachside/e2b` (equivalent pnpm/Bun commands work). Core alone supports independently authored adapters. The command line installs with `npm install -g @beachside/cli` and loads adapters at run time from `~/.config/beachside/adapters`, so it ships no adapter.

Adapter authors install `@beachside/adapter` and import `@beachside/adapter/testing` for the conformance suite.
