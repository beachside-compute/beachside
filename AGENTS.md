# Working in Beachside

Beachside is a TypeScript SDK for working with sandbox providers.

## Find your way

- `packages/sdk` — public SDK and official provider entrypoints.
- `packages/adapter` — public adapter authoring API and conformance helpers.
- `packages/providers/*` — provider implementations and native-boundary fixtures.
- `apps/docs` — public documentation.
- [ROADMAP.md](ROADMAP.md) — planned work. Shipped behavior lives in code, tests, changelogs and the docs.
- [.agents/skills](.agents/skills) — task guidance, including [provider research briefs](.agents/skills/provider-research/SKILL.md) and [adding official or third-party adapters](.agents/skills/add-provider/SKILL.md).

## SDK experience

Beachside should let applications switch providers with changes concentrated in adapter setup. Use a small, consistent SDK vocabulary and sensible native defaults; adapters handle provider mechanics. Put meaningful provider choices in adapter configuration rather than requiring capability negotiation, permission flags, or native options throughout application code. Document each adapter's defaults, guarantees, and limitations. Report unsupported operations clearly, preserve confirmed outcomes and resource identities, and never hide a replacement resource or silently weaken an explicitly configured guarantee. Prefer this experience over exact parity between native APIs.

## Rules

- **Packages:** core is `beachside`; official packages are `@beachside/<name>`; private workspaces are `@beachside-internal/*` and never published. Adapters export `<provider>Adapter` plus an optional `<provider>()` factory; docs show `Beachside.connect({ adapter, credentials, config })`.
- **Dependencies:** the SDK never depends on provider packages or native SDKs. `@beachside/adapter` never depends on the SDK. Each adapter owns its native dependencies.
- **Validation:** use Zod 4 at each IO or trust boundary, once. Validate provider responses for identity, scope and effect, and accept harmless extra fields. Keep secrets and command output out of diagnostics.
- **Effects:** never retry a create, delete or other mutation automatically. A mutation that can't be confirmed is reported as unknown, with its reference kept for observation. Check scope and identity before acting on a resource, and never delete user data automatically.
- **Status:** implemented, fixture-tested and live-tested are separate claims. Only the generated support matrix and `LIVE-EVIDENCE.md` record live results.

## Make changes

Read the relevant package, nearby tests and docs before editing. Use tested examples for available behavior; proposals do not authorize new features.

Keep changes focused. Preserve unrelated edits and coordinate shared files. User-visible changes to packages listed in `scripts/release-packages.json` require a `.changeset/*.md` file (or the `no-changeset` PR label for internal-only changes).

## Validate and hand off

Use the Bun version in `package.json` and install with `bun install --frozen-lockfile`. Root scripts provide:

- `bun run check` — package builds and TypeScript checks.
- `bun run test` — builds and tests; use focused tests during iteration.
- `bun run lint` and `bun run format:check` — source checks.
- `bun run package:smoke` — packed consumer qualification for package/API changes.
- `bun run docs:check` — public docs, generated references and examples.

Run relevant checks and required CI gates. Run shared builds sequentially; avoid repository-wide formatting for small changes.

Review the diff, update affected docs/tests, and report results and untested behavior. Follow task-specific review and merge requirements; no particular editor, agent or model is required by this file.

Use deterministic fixtures. Live provider calls, paid resources and publication require explicit authorization. Never commit secrets or erase user data during setup/testing.

Use the `Deploy docs` workflow for documentation releases. The provider skills in `.agents/skills/` define the scope of provider work. Provider reviews stay read-only.
