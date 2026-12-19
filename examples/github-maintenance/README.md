# Daily Code Gardener

To have fx find cleanups and open a draft PR, use the [one-file Code Gardener](../recipes/code-gardener.yml) and [setup guide](https://beachside.run/docs/recipes/code-gardener/). This version checks two fixed rules in TypeScript and runs entirely on GitHub Actions.

At 08:17 UTC each day, the job checks your default branch and opens a draft PR if it finds something to remove. It skips the run if a cleanup PR is already open.

For issue research, choose the [rule-based triager](TRIAGE.md) or [run Pi in a sandbox](https://beachside.run/docs/recipes/issue-triager/).

## What qualifies

- A top-level `test.skip` in a `.test.ts`, `.test.js`, `.spec.ts` or `.spec.js` file needs an active `node:test` in the same file with the identical zero-argument arrow callback. The callback must consist of a single `node:assert/strict` assertion. The draft links to both lines. Keep tests with comments, focused runs, ambiguous imports or signs of quarantine. The check compares source text. Only a project test run can confirm the retained test actually runs.
- A standalone, top-level line such as `// TODO(drop-after-merge #37): remove this compatibility note` opts the **comment** into removal. The recipe checks that PR 37 merged into this repository’s default branch and its merge commit is an ancestor of the scanned commit. If the PR or its merge commit is missing, deleted or transferred, the comment stays. Authorization, rate limit and server errors stop the run.

Each run rotates through up to 24 regular UTF-8 JavaScript or TypeScript files of at most 32 KiB under `src`, `test`, `tests`, `apps` and `packages`. It checks up to four merge references and proposes at most five deletions in three files. It skips generated paths, symlinks, invalid UTF-8, unparseable files and edits that would change the surviving statements. It never executes the project. Review `github.ts` for the path filter and `prune.ts` for the criteria.

## Install

1. Check for another cleanup workflow, open draft or `beachside/code-gardener` branch. Inspect existing edits before updating. Use a protected default branch on GitHub.com. Review the pinned actions, workflow, recipe and dependency lock from the same revision.
2. With Bun 1.4.4 run the following in a standalone copy of this directory, away from credentials and parent workspaces.

   ```sh
   bun install --frozen-lockfile --ignore-scripts
   bun test gardener.test.ts
   ```

3. Copy `package.json`, `bun.lock`, `github.ts`, `prune.ts`, `gardener.ts` and `gardener.test.ts` to `.github/beachside/maintenance/` in your repository. Copy `gardener.yml` to `.github/workflows/code-gardener.yml`. Preserve any reviewed shared files. Change the [UTC schedule](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) in that copy. Merge the reviewed setup through your normal checks.
4. The job uses the [repository token](https://docs.github.com/en/actions/how-tos/writing-workflows/choosing-what-your-workflow-does/controlling-permissions-for-github_token) with `contents: write` and `pull-requests: write`. The repository and organization must permit Actions to create pull requests. Keep branch protection. No broker, model, provider key or OIDC grant is used. Budget for Actions minutes. Set the repository variable `CODE_GARDENER_ENABLED` to `true` only after approving the access and schedule.

## Verify and recover

Test on an authorized repository first. In Actions, choose **Daily code gardener** and **Run workflow** on the default branch. Manual runs use the same enable flag, scan window, access and draft creation policy as the daily schedule. Verify a quiet run before adding a candidate. Commit a duplicate skipped test next to a retained assertion in a small test file. Confirm the draft’s bot author, exact repository, base, branch, head, diff, links and retained assertion. Run the workflow again on the default branch. The second run should return `existing` with the same PR. A run without candidates must leave the branch absent. Check the required CI explicitly before merging a token-created draft.

The job never pushes over an existing branch, merges, deletes a ref or repeats a write. If a reply is lost, look up the branch and PR in GitHub. Verify the commit’s parent, edited files and ownership. If a ref exists without a PR, reconcile that exact commit manually before another run. After merge or closure, verify the ref contains no other work before an authorized maintainer removes it. An existing ref blocks new proposals.

Disable by clearing `CODE_GARDENER_ENABLED`. Reconcile any outstanding draft and then remove only this workflow and its unshared files. The tests use local fixtures. They do not create a real branch or prove repository permissions.
