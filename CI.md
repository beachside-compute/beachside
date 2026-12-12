# Continuous integration

The [CI workflow](.github/workflows/ci.yml) builds the shared graph once per commit and runs independent validation jobs against those fresh outputs.

| Job         | Coverage                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `scope`     | Selects changed-path coverage on PRs and checks whether a `main` push matches a verified PR tree.     |
| `quality`   | Lint (`oxlint`), format check (`oxfmt`), CI helper script tests, and PR changeset enforcement.        |
| `build`     | Locked install and dependency-ordered concurrent package builds (`build:packages`).                   |
| `typecheck` | Concurrent workspace typechecks against the fresh build (`check:built`).                              |
| `offline`   | SDK, adapter, provider and qualification fixtures, with test files run in parallel.                   |
| `packed`    | Isolated Node/Bun consumers and observability fixtures when packaging inputs change.                  |
| `release`   | Stable/prerelease release rehearsal (`release:fixture`) when the release tooling changes.             |
| `docs`      | Content/type checks, generated TypeScript and provider evidence, static site and executable examples. |
| `verify`    | Requires selected validation jobs to succeed (or confirms reuse) and publishes the verified PR tree.  |

Packed validation runs when manifests (including export maps), dependency locks, TypeScript/build configuration, package ignore files, public build entrypoints, package assets, qualification code or the packed recovery example change. Changes to CI workflows, release scripts or Changesets configuration also select it. Routine implementation edits, tests outside the qualification harness, documentation and changeset prose do not select it. Manual CI dispatches and unavailable base commits select packed validation conservatively. Renames check both the old and new paths.

When a PR's only code changes are under `examples/`, `actions/` or `tools/`, `offline` runs only the tests in those directories, since nothing else imports them. A change to a `package.json`, `tsconfig` or ignore file there runs the full suite.

When a same-repository PR passes full CI (`full == true`, `docs == true`, and `tests == all`), `verify` publishes a `verified-tree-<attempt>-<tree>` artifact containing `HEAD^{tree}` of the tested merge commit. On a subsequent `push` to `main`, `scope` looks up the merged PR's passing `CI` run and reuses it when the tree matches (such as a PR merged up to date with `main`), skipping `quality`, `build`, `typecheck`, `offline`, `packed`, `release`, and `docs`. PRs that narrowed scope (`docs == false` or `tests != all`), fork PRs, direct pushes, or merges whose tree moved past the tested PR run fall back to full verification on `main`.

The `release` job runs the stable/prerelease rehearsal when release scripts (`release`, `release-fixture`, `check-installers`, `check-release-deps`, `check-pr-changeset`, `npm-bootstrap`, `refresh-workspace-lock`, `assert-pending-changesets`), `scripts/release-packages.json`, Changesets configuration, the CI, release or version workflows, or the root `package.json` change. It tests the release tooling rather than the packages being released, so the release workflow no longer repeats it. Manual dispatches and unavailable base commits select it conservatively. The npm/pnpm/Bun installer checks of the exact release tarballs stay in the release workflow.

The release workflow reuses a CI run only when that run passed on the same tree as the release commit with `quality`, `build`, `typecheck`, `offline`, `packed` and `docs` all succeeding; a run that skipped `packed` does not count. Otherwise it runs the full qualification itself, including for code changes whose PR skipped packed validation. Ordinary PR builds, typechecks, offline tests and docs checks still run on every PR.

The build job archives fresh package `dist` directories. Consumer jobs restore the artifact from the same workflow run and commit after their locked install. There is no cross-run build cache. One-day artifact retention can require rebuilding an older run. Both `build:packages` and `check:built` run independent packages concurrently via `scripts/run-workspace-tasks.mjs` while respecting build dependency edges.

`check`, `test`, `build`, `package:smoke` and `docs:check` rebuild their prerequisites. The `:built` variants require matching fresh outputs; they do not infer freshness from existing `dist` directories.

The [release workflow](.github/workflows/release-npm.yml) always builds, packs the exact tarballs and checks them with npm, pnpm and Bun in parallel. It also runs lint, typechecks, SDK tests, packed consumer checks, tracing checks and documentation checks unless a complete CI run (including `packed`) already passed on the same tree. Publication requires an exact version tag reachable from main, qualified artifacts, a non-dry-run dispatch and the protected `npm` environment. Ordinary CI does not publish packages or call live providers.
