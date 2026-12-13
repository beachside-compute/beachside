---
name: review-provider-pr
description: Review a pull request that adds a net-new sandbox provider adapter to Beachside. Audits implementation completeness against the SDK surface, hunts contract-level bugs, and verifies every native call against the provider's official docs and pinned SDK. Use for "review provider PR", "review new adapter", or auditing a PR like a new @beachside/<provider> package.
---

# Review a net-new provider PR

A provider PR is not a normal feature PR. It adds a whole native boundary, so "tests pass" proves little: the fixture is written by the same author as the adapter. The review must establish three things, in this order:

1. **Completeness** — does the adapter cover the Beachside surface a user expects from this provider, and does it honestly report what it cannot do?
2. **Native fidelity** — is every provider call what the provider's own docs/SDK actually specify?
3. **Correctness** — does the adapter satisfy the Beachside contracts under failure, not just the happy path?

Completeness and native fidelity are the highest-value axes. Do not let a passing `adapterSuite` substitute for either.

## Hard rules

- Review the **actual diff and code**, not the PR description. Treat every claim in the PR body as unverified until matched to a line of code and to provider evidence.
- **No live provider calls, paid resources, publishing, or deployment.** This skill is a read-only review.
- Do not modify code, commit, or post GitHub comments. Produce findings; posting is a separate, explicitly approved step.
- Cite evidence: `file:line` for code, a Beachside spec/type for contracts, and a provider doc URL plus version/date (or pinned SDK source) for native claims.
- Distinguish **fixture-tested**, **packed-tested**, and **live-qualified**. Never accept fixture coverage as proof of provider behavior.
- If provider docs or SDK source cannot be reached, say which claims are unverified instead of guessing.

## Inputs and context to load

Before reviewing, read:

- `.agents/skills/add-provider/SKILL.md` (the implementation contract) and `packages/adapter/src/index.ts` (the actual public surface).
- `apps/docs/src/content/docs/docs/guides/adapter-capabilities.md`, `apps/docs/src/content/docs/docs/guides/snapshots-and-volumes.md`, `apps/docs/src/content/docs/docs/guides/recovery.md`, `AGENTS.md`.
- The provider research issue linked from the PR, and the provider's official docs plus the **exact pinned native SDK version** from `package.json`/lockfile. Inspect that version's source when docs are thin.
- `.agents/skills/qualify-provider/SKILL.md` for what live evidence does and does not prove.
- `AGENTS.md` for repo-wide expectations.

Identify from the diff: provider key, package name, native SDK + pinned version, research issue, claimed scope, claimed exclusions, and experimental/live status.

## Step 1 — Completeness audit

Build a coverage table for the Beachside surface below. For each row choose one status and attach evidence:

`implemented+tested` · `implemented+untested` · `honestly-unsupported` (native absence or contract conflict, with citation) · `missing` (should exist but is absent) · `not-applicable`

### Package and repo wiring

- `packages/providers/<name>/package.json`: ESM + declarations, depends on `@beachside/adapter` + pinned native SDK, **not** on `beachside` at runtime; correct `exports`; no private workspace imports in the artifact.
- Root `package.json` `build:packages` / `check:built` chains; `scripts/release-packages.json` + changeset; `apps/docs` dependency if examples import it.
- CLI descriptor in `packages/cli/src/providers.ts` (credentials/config → env vars) and its test.
- `packages/sdk-qualification/provider-qualification/support.ts` + profile; `package-smoke.mjs`; installer checks.
- Public exports: `<provider>Adapter`, `create<Provider>Adapter(options)` (injectable transport/timing), and `<provider>(options)` factory built with `bindAdapter`, all from `index.ts`.

### Adapter definition and connection

- `defineAdapter` with stable lowercase `name`, `displayName`, `z.strictObject` config and credential schemas; **no provider IO at import or definition construction**.
- `connect` registers `host.onClose` before fallible verification, validates setup, creates the native client, and verifies scope with authenticated read-only IO.
- `scope.authority` is real (not just a caller-supplied account string) and `scope.partition` holds every routing input that changes native identity (region, endpoint, project). Credentials never appear in `scope`, tokens, errors, or logs.
- `defaultImage` and `defaultNetworkPolicy` come from setup; advertised support matches actual enforcement.

### Core operations

| Surface | What must be true |
| --- | --- |
| `create` | Exactly one native submission; `ctx.submissionId` carried for correlation; unsupported image kinds/network/region/labels/mounts/env/requirements rejected in `prepare` before dispatch; `state: "running"` only after confirmed readiness; `supports.createEnv` only when create-time env reaches every command, process, terminal, and reopen. |
| `destroy` | Native delete attempted; `computeStopped: true` only after confirmation; retained resources reported honestly. |
| `reopen` / references | `sandboxReference(provider, scope, nativeId, { operation, submission })`; `reopen` checks `assertResourceScope`; references rebuild from current credentials. |
| `sandboxList` / `inventory` | References are ones `reopen` accepts and are built only from native evidence; create `labels` returned (or `null`); `createdAt` returned (or `null`); pagination and ownership verified. |
| `inspect` | Starts from `unknownSandboxFacts()`; fills only known expiry/idle/resources; reports actual size as a `resources` fact. |
| `exec` | Accurate `commands: ["argv"]`/`["shell"]`; argv and shell preserved distinctly; binary stdout/stderr; combined output bound; `finiteStdin: "bytes"` only with real bounded EOF. |
| `processes` | Declares only real `supports` (sustained/binary output, signals, terminal, reopen, stdin, status, execCapture); no declarations without fixture proof. |
| `files` | `maxBytes` enforced; byte fidelity; `overwrite`/`noClobber` advertised only with native atomic semantics; read/write streams do not buffer the whole file; `stat`/`exists`/`list`/copy/move/remove behavior is complete or omitted. |
| `preview` | Access mode (`protected`/`public`) matches what is actually enforced; unsupported access rejected; ports and headers correct. |
| `renew` / `suspend` / `resume` | Present only when native semantics match; `renew` reports resolved limits honestly; suspension reports whether processes and connections survive. |
| `images` | Prepared/OCI declared only as supported; inspect/list/delete wired if inherited by the capability surface; image-build recovery honest. |
| `snapshots` | Follows the snapshots and volumes guide: no-argument default, typed options only for real choices, capture/restore/inspect/list/delete, source restoration and partial-failure handling, advertised preservation and freshness. |
| `volumes` | Create/inspect/mount/reopen/delete only when native storage guarantees exist; absence is `unsupported`, not emulated. |
| Recovery | `prepare` is read-only; `submit` is the only effect; `observe` is read-only and never retries; `ctx.unknown` for lost responses/timeouts; `ctx.reject` only for definitive no-effect rejection; versioned bounded tokens with no secrets, clients, or functions. |
| Setup options | Shared names `image`, `network`, `resources`, `lifecycle`, `preview`; `smallestSize(...)` used; `resources` minimums rejected before IO; network defaults to `"blocked"` only when egress is really blocked; provider-specific keys only for real choices. |

### Tests and docs

- `adapterSuite` + `snapshotSuite` (when snapshots) against a deterministic native-boundary fixture with two genuinely different scopes, effect/release counters, lost/held responses, and proof native retries are disabled.
- Focused tests per declared operation: pre-mutation rejection, scope mismatch, loss after one effect, observation without replay, byte/argv fidelity, bounds, setup defaults, resources selection, cleanup.
- At least one test connected through `beachside`; package smoke extended.
- Provider page + README: setup, defaults, credentials, image/network prerequisites, capabilities, limitations, recovery limits. Support matrix, sidebar badge, landing chip, and guide tables updated.
- Experimental status and fixture/packed/live distinctions are accurate. A live run is claimed only with evidence; missing live qualification is stated.

## Step 2 — Native fidelity audit

This is where most new-provider bugs hide. For **every** native call the adapter makes (grep `fetch`, HTTP clients, SDK methods, guest helper commands):

1. Determine the exact native API: method/verb, path or SDK function, request fields, response fields, status codes, pagination, limits, TTL/clock semantics, auth.
2. Confirm it against the provider's official docs **and** the pinned SDK source at that version. Note if the PR uses an unreleased or mismatched API.
3. Verify defaults and units (seconds vs ms, bytes vs MiB, age vs absolute expiry), error shapes, and whether the provider's SDK adds hidden retries or transforms output.
4. Verify guest-side assumptions (shells, `python3`, `setsid`, `fallocate`, base64 availability) against the advertised image/runtime, and that prerequisites are documented.
5. Check that the PR body's mapping claims match the code. Flag divergences and undocumented assumptions.

Produce a native-mapping table:

| Operation | Adapter code | Native call | Provider evidence (URL + version) | Verdict |
| --- | --- | --- | --- | --- |

## Step 3 — Correctness / bug hunt

Hunt specifically for the failures a fixture written by the author will miss:

- **Exactly-once and no replay**: one outbound mutation per attempt; lost responses reconciled by submission id/slug; no resend; `observe` never mutates.
- **Outcome classification**: timeout/lost response/ambiguous status → `unknown`, not `reject` or absence; backend 404/`null`/`NON_RESPONSIVE` is not automatically success/refusal.
- **Secrets**: no credentials or env values in tokens, references, errors, logs, or listed metadata.
- **Bounds**: output bound enforced on the provider *and* in the guest while running; file reads bounded; no unbounded buffering.
- **Cancellation**: abort signals propagated; polling stops; remote cancellation never claimed just because the SDK stopped waiting.
- **Race/lifecycle**: per-attempt identity collisions, readiness races, cleanup registered exactly once, suspend vs poll interactions, reopen after source deletion.
- **Type boundaries**: no unjustified casts/non-null assertions; discriminated inputs narrowed; runtime validation at every provider I/O boundary; no private workspace types in declarations.
- **Files**: symlink/`stat` semantics, 416/`Content-Range` EOF handling, owner restoration, atomic no-clobber, large-stream staging.
- **Snapshots**: capture scope/memory claims, immutable restore, cleanup of partial artifacts, source lifecycle on failure.

If the working tree is clean, run the provider's focused offline tests and typecheck (`bun test packages/providers/<name>`, `bun run check`) and report results. Do not run live suites.

## Step 4 — Deliver findings

Output one consolidated review:

1. **Verdict** — ready / ready-with-fixes / not-ready, one sentence.
2. **Coverage table** — every row above with status and evidence.
3. **Native mapping table** — operation → code → native call → provider evidence → verdict.
4. **Findings**, grouped `must-fix` then `suggested/nit`. Each finding needs `file:line`, the violated Beachside contract or provider behavior (with citation), user impact, and a concrete fix.
5. **Verification performed** — commands run, and what was not verified (live behavior, inaccessible docs, unrun environments).
6. **Divergences from the research issue** — scope, defaults, or claims that changed, and whether they are justified.

Classify a finding as `must-fix` when it breaks completeness for an advertised/in-scope operation, misstates a native guarantee, can lose data or double-apply an effect, leaks secrets, or would fail a user's first real workflow. Keep style preferences out. If nothing actionable survives verification, say so explicitly.
