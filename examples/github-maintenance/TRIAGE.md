# Rule-based GitHub issue triager

Want Pi to investigate the issue in a sandbox? Use the [one-file Pi workflow](https://beachside.run/docs/recipes/issue-triager/). This version uses fixed rules and runs entirely in GitHub Actions.

Add the `research` label to an open issue to get one editable research comment with code links, related work, a reproduction plan, open questions and proposed acceptance criteria. Set `ISSUE_TRIAGER_LABEL` to the exact label name without extra whitespace. Matching ignores case. A maintainer must enable the workflow before it runs.

## Install

1. Check for an existing triage job, bot marker or modified copy. Review the workflow and the files below from the same commit. Use GitHub.com with a protected default branch.
2. Copy `github.ts`, `research.ts`, `triage.ts`, `triage.test.ts`, `package.json` and `bun.lock` into a standalone directory, away from credentials and parent workspaces. With Bun 1.4.4 run the following.

   ```sh
   bun install --frozen-lockfile --ignore-scripts
   bun test triage.test.ts
   ```

3. Commit those six files to `.github/beachside/maintenance/`. Put `triage.yml` at `.github/workflows/issue-triager.yml`. Compare shared files with any existing [Code Gardener](README.md) installation before changing them. Review and merge the setup PR through normal checks.
4. Review [the event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issues) and [token permissions](https://docs.github.com/en/actions/how-tos/writing-workflows/choosing-what-your-workflow-does/controlling-permissions-for-github_token). The job needs `contents: read`, `pull-requests: read` and `issues: write`. GitHub grants broader issue management than the recipe uses. Its only writes create or update its own research comment. It requests no contents write access, OIDC token, model, sandbox or broker grant. Allow for GitHub Actions minutes and API quotas.
5. Create or choose the label. Set `ISSUE_TRIAGER_ENABLED` to `true` only after authorization. Apply the chosen label to a test issue. No scheduled job or repository secret is required.

This recipe uses only the repository token. Cloud and credential-broker workflow trust allow `schedule` and omit `issues`. Adding a direct OIDC grant on `issues.labeled` requires coordinated changes to both trust schemas and their OIDC policy tests before enabling it.

## What the comment means

This is static research. Treat every issue as untrusted. The workflow reads the event file and fetches the current issue from GitHub. It never runs commands from the report, executes repository code or forwards the text to a model. It publishes fixed prose, links into the same repository, matching function names from source, and explicitly reported HTTP status numbers. It omits issue text, code snippets and PR patches.

The recipe checks the last 100 updated [issues and PRs](https://docs.github.com/en/rest/issues/issues#list-repository-issues) plus up to five distinct local references such as `#123` or a GitHub issue or PR URL. It skips foreign, deleted or transferred references without following redirects. It scans recent results for a link back to the issue, stopping at the first match in each body. For up to three related PRs it checks the first 100 changed files for overlap. A full page gets a note about that limit. A closed PR with a merge timestamp appears as `closed, merged`. It ranks eligible files using the title, report and named paths, then inspects up to 20 small JS and TS files at the default-branch commit. It links up to three source locations and two tests. A lexical match is a lead. Confirm the cause, reproduce locally and review the acceptance criteria before implementation.

## Verify, recover and remove

- On a test issue, include a real file path, a local PR reference and a report such as `Expected HTTP 200. Actual HTTP 401.` Confirm the code links, PR state, bot account and issue number. Unrelated labels must produce no write.
- Remove and reapply the label. Unchanged inputs should yield `existing` with the same [comment](https://docs.github.com/en/rest/issues/comments). Change the issue body and relabel to update the same comment ID. A default branch change also refreshes the research on the next label event.
- The workflow serializes runs per issue. It checks current issue identity, label, state, contents, default branch and prior comment before publishing. It reads back the bot comment after the write. A failed or superseded job requires inspection. GitHub does not make these reads and the write atomic. Avoid editing the generated comment during a run.
- The bot can create, verify and update the 500th comment. It stops before creating a 501st comment, or if it finds more than 500 comments, multiple matching bot comments or an altered generated body. Keep the marker intact. Never retry a write without checking the issue first. No comments are deleted automatically.
- Clear `ISSUE_TRIAGER_ENABLED` to stop new runs. Remove the workflow and its unshared files after checking pending work. The fixture suite does not publish a live comment.
