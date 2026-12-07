---
name: update-provider
description: Audit and update an existing Beachside provider adapter (@beachside/<provider>). Checks for newer native SDK versions, diffs upstream SDK declarations and runtime behavior, reviews current provider docs for feature gaps or simplifications, updates fixtures/tests, and fixes documentation and qualification drift. Use when refreshing, auditing, or upgrading an existing provider adapter.
---

# Update a Beachside provider adapter

Provider APIs and native SDKs evolve quickly. An adapter that was accurate when first shipped can fall behind on SDK releases, new native capabilities, wire protocol changes, and documentation or qualification metadata. Use this workflow to keep existing `@beachside/<provider>` adapters current, well-structured, and honest.

Always audit first and gather evidence before editing code. Live provider calls, paid resources, publishing, and deployment require explicit authorization from the user.

## References

- Adapter authoring contract: `.agents/skills/add-provider/SKILL.md`
- Qualification & live evidence rules: `.agents/skills/qualify-provider/SKILL.md`
- Public adapter surface: `packages/adapter/src/index.ts`
- Repo conventions: `AGENTS.md` and `specs/package-conventions.md`

## Phase 1 — Audit current state and upstream truth

Inspect both the local adapter and the provider's current upstream SDK and docs in parallel.

### 1. Local inventory

Read:

- `packages/providers/<provider>/package.json` — pinned native SDK version, `description`, `dependencies` vs `devDependencies`, `engines`.
- `packages/providers/<provider>/README.md` — setup defaults, behavior, limitations, links.
- `apps/docs/src/content/docs/docs/providers/<provider>.md` — public provider guide, "What works" table, limits.
- `packages/sdk-qualification/provider-qualification/<provider>-profile.ts` — `nativeVersion`, `support.features.<feature>.support` (`supported | conditional | unsupported`) and `note` entries, and `connection()` config (plus `packages/sdk-qualification/provider-qualification/support.ts` for official overview caveats).
- `packages/providers/<provider>/qualification/support.md` (if present) and `apps/docs/src/content/docs/docs/providers/support.md`.
- `packages/providers/<provider>/src/` — `adapter.ts`, `transport.ts`, `fixture.test-support.ts`, and any helper modules (`exec.ts`, `filesystem.ts`, `process.ts`, `terminal.ts`, `regions.ts`).

Run the existing test suite (`bun test packages/providers/<provider>`) to confirm the baseline before making changes.

### 2. Upstream SDK diff (do not rely on changelogs alone)

Check the npm registry for the native SDK (and key transport dependencies such as `@grpc/grpc-js`):

```sh
npm view <sdk-package> versions --json | tail -n 30
npm view <sdk-package> version dist-tags description homepage --json
```

When newer versions exist, unpack the latest tarball into a temporary directory and diff both its declarations (`.d.ts`/`.d.mts`) and relevant runtime files (`.js`/`.mjs`) against the currently installed pinned package (resolving its actual installed path, since Bun may hoist dependencies and SDK layouts vary):

```sh
INSTALLED=$(bun -e 'console.log(require("node:path").dirname(require.resolve("<sdk-package>/package.json", { paths: ["packages/providers/<provider>"] })))')
TMP=$(mktemp -d)
(cd "$TMP" && npm pack <sdk-package>@<latest> --silent && tar -xzf *.tgz)
# 1) API surface diff (declarations)
diff -ru --exclude='*.map' --exclude='*.js' --exclude='*.mjs' --exclude='*.cjs' "$INSTALLED" "$TMP/package"
# 2) Runtime behavior diff (for changed modules you plan to touch)
diff -ru --exclude='*.map' --exclude='*.d.*' "$INSTALLED" "$TMP/package"
rm -rf "$TMP"
```

Always inspect the runtime implementation (`.js`/`.mjs`) for any new feature you consider adopting, especially retry behavior, fatal handshake errors, default values, and wire field names.

### 3. Upstream provider documentation

Check the provider's current official documentation (quickstart, API reference, SDK reference, limits, regions, plans, networking/egress, previews, snapshots, forks, disks/volumes, SSH, PTYs). Look for:

- Newly added regions, machine sizes, or default images/sizes.
- Changed plan limits, default timeouts, or timeout actions (e.g., pause vs delete).
- New native capabilities that close Beachside gaps (labels, protected previews, machine-scoped tokens, version-pinned snapshot restores, egress allowlists, server-side list filtering, native PTY/streaming).
- Behavioral or default changes that could break existing adapter assumptions (e.g., org-wide proxy-auth defaults affecting public preview routes).

## Phase 2 — Evaluate gaps, upgrades, and simplifications

Classify every upstream change and local finding into one of three buckets:

### 1. Adopt now (safe, high-value improvements)

- **Closing Beachside surface gaps** using native APIs: e.g., native labels on `create`/`fork`/`snapshot.restore`/`sandboxes.list` (enabling `beachside gc`), protected HTTP previews with short-lived scoped tokens, version-pinned snapshot restores (`snapshotVersion`), `lifecycle.onTimeout` (`"pause" | "delete"`), or server-side `?name=` filtering for recovery lookups.
- **Hardening against upstream default drift**: e.g., explicitly passing `auth: "off"` on public preview routes and verifying `route.auth === false` on lookup so an org-level auth default cannot silently gate public previews.
- **Protocol upgrades in the native SDK**: if the new SDK version upgrades its wire protocol (for example, JSON WebSockets → multiplexed protobuf frames), update `fixture.test-support.ts` to speak the new wire protocol so deterministic tests continue exercising the real SDK transport. Put test-only codec packages in `devDependencies`, never production `dependencies`.
- **Simplifications and cleanup**: replace deprecated config aliases (`size`, `networkPolicy` → `resources`, `network`), remove workarounds for fixed SDK bugs, and keep `adapter.ts` modular when extracting cohesive helpers makes it clearer without changing behavior.

### 2. Defer intentionally (document why)

Do **not** blindly wire every new SDK option. Defer and document when:

- **Unverified wire compatibility risk**: a new SDK flag fails fatally on older server/VM agents (for example, a PTY cursor flag that aborts the session if the gateway does not return a cursor handshake frame) and has not been live-verified across the provider's fleet.
- **Contract mismatch**: a native feature solves a different problem than Beachside's contract (for example, interactive browser OAuth login does not match Beachside's programmatic header-authenticated `preview.access: "protected"` contract).
- **Outside Beachside's SDK surface**: provider-specific features like managed VPN tunnels, desktop/VNC, git hosting, or GPU flags unless explicitly requested.

Always note deferred items and their rationale in your audit summary and PR description.

### 3. Audit documentation, metadata, and qualification drift

Check every one of these common drift points:

- `packages/providers/<provider>/package.json`:
  - Remove stale `"Experimental"` wording from `description` once the provider is Supported.
  - Keep the native SDK pinned to an exact version.
- `packages/providers/<provider>/README.md`:
  - Pinned SDK version matches `package.json`.
  - No contradictory "not wired yet" notes for features already implemented.
  - All new setup options (e.g., `ssh`, `onTimeout`, `preview.access`, `network` allowlists) are in the Setup defaults table.
  - Research issue links point to `beachside-compute/beachside` (not legacy org URLs).
  - Live qualification summary matches the latest recorded results (not an older baseline).
- `apps/docs/src/content/docs/docs/providers/<provider>.md`:
  - Pinned SDK version matches `package.json`.
  - "What works" `Live tested` column matches `qualification/support.md` and `apps/docs/src/content/docs/docs/providers/support.md`.
  - Default sizes, limits, org/region rules, and unsupported lists match current adapter behavior.
- `packages/sdk-qualification/provider-qualification/<provider>-profile.ts` (and `support.ts`):
  - `nativeVersion` matches the bumped SDK version.
  - `support.features.<feature>.support` reflects any newly added Beachside workflows (such as `previewProtected`), and `support.ts` overview `limits`/`note` stay consistent with the provider guide.
  - Caveat `notes` do not say `"No live qualification yet"` / `"live not-run"` / stale baseline hashes or outdated identity claims (such as key fingerprints) when superseded.
  - `connection()` uses current setup option names rather than deprecated aliases.
- **Historical live evidence integrity**:
  - **Never** edit recorded `nativeVersion`, commits, or dates inside `qualification/results/*.json` or `live-qualification.md`—those are immutable historical records of when live tests actually ran.
  - When `<provider>-profile.ts` or `support.ts` changes, regenerate the derived support tables instead of hand-editing them:
    - `bun packages/sdk-qualification/provider-qualification/render.ts --profile packages/sdk-qualification/provider-qualification/<provider>-profile.ts --results packages/providers/<provider>/qualification/results --output packages/providers/<provider>/qualification` (when the provider keeps a local `qualification/` folder)
    - `bun packages/sdk-qualification/provider-qualification/render.ts` (regenerates `LIVE-EVIDENCE.md` and `apps/docs/src/content/docs/docs/providers/support.md`)

## Phase 3 — Implement, test, and validate

1. **Branch cleanly off `main`**: keep each provider update on its own independent branch (e.g., `feat/<provider>-sdk-<version>` or `chore/<provider>-sdk-update`).
2. **Update dependency & lockfile**: bump the exact version in `packages/providers/<provider>/package.json` and run `bun install`.
3. **Implement code & fixture updates**: keep changes focused, preserve single-attempt mutation guarantees, validate inputs before any provider IO, and enforce identity/tamper checks on reads.
4. **Strengthen deterministic tests**: add assertions for every new or hardened behavior (e.g., explicit `auth: "off"` / `"on"`, tampered-auth `CONFLICT` rejection, label round-trip and invalid-label rejection before dispatch, `onTimeout` action mapping, version-pinned restore fields).
5. **Add a changeset**: create `.changeset/<provider>-sdk-update.md` (`minor` when adding user-visible capabilities like protected previews or labels; `patch` for SDK/doc/metadata refreshes).
6. **Format and run all checks**:
   - Format modified files with `bunx oxfmt <modified files...>` (avoid repo-wide formatting so unrelated or untracked files are untouched).
   - `bun run --cwd packages/providers/<provider> check`
   - `bun run --cwd packages/providers/<provider> build`
   - `bun test packages/providers/<provider> packages/sdk-qualification/provider-qualification/support.test.ts`
   - `bun run lint` (0 warnings, 0 errors)
   - `bun packages/sdk-qualification/provider-qualification/render.ts --check`
   - `bun run format:check` (confirm 0 tracked files have format issues)
7. **Review diff and hand off**: check `git status` and `git diff --stat`, commit only intended files, push, and open a PR summarizing:
   - SDK version bump and any wire protocol updates
   - New capabilities adopted and tests added
   - Upstream additions intentionally deferred (with rationale)
   - Docs, README, and qualification drift fixed
   - Exact validation commands and results (distinguishing offline fixture tests from live qualification)
