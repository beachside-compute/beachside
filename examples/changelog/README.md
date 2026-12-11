# Weekly changelog with Pi

A GitHub Actions workflow that turns the week's package release notes into one human-readable entry on [beachside.run/changelog](https://beachside.run/changelog/), and opens a pull request with it. It runs Pi the same way as the [pull request review](../pr-review/README.md): in a Freestyle sandbox, with the model reached through the [credential broker](https://beachside.run/docs/credential-broker/).

- [`.github/workflows/changelog.yml`](../../.github/workflows/changelog.yml) runs [`run.ts`](run.ts) on Fridays at 12:00 UTC, and on demand.
- [`PROMPT.md`](PROMPT.md) tells Pi what to write.

## What it does

1. Diffs every `packages/*/CHANGELOG.md` from the commit that added the last entry, or over the last seven days before the first one. Changesets already wrote these notes at release time; the job drops dependency bumps, commit links and credits. A week with no release stops here.
2. Creates a sandbox with a 30-minute lifetime and a grant for the model gateway only. Pi gets no GitHub token.
3. Writes the notes into the sandbox and runs `pi --print` with [`PROMPT.md`](PROMPT.md). Pi writes `/tmp/changelog-entry.md` and a draft X post, or nothing when no change is user-visible.
4. Copies the entry to `apps/docs/src/content/changelog/YYYY-MM-DD.md` and opens a `changelog/YYYY-MM-DD` pull request with the post draft in its body. Nothing is merged or posted.

Pull requests opened with `GITHUB_TOKEN` do not start other workflows, so push to the branch, or close and reopen the pull request, to run CI before merging.

## Setup

It uses the review bot's secrets and variables (`FREESTYLE_API_KEY`, `BEACHSIDE_BROKER_URL`, `BEACHSIDE_BROKER_AUDIENCE`, `PR_REVIEW_GATEWAY`, `PR_REVIEW_MODEL`, `PR_REVIEW_GATEWAY_INTEGRATION`, `PR_REVIEW_DEBUG`) and skips itself while `BEACHSIDE_BROKER_URL` is empty.

The broker has to trust `changelog.yml` on the default branch for the `schedule` and `workflow_dispatch` events, with only the model gateway integration. On Beachside Cloud, add it under Credentials, GitHub Actions. On a self-hosted broker, add it to `githubActions` the same way as the [pull request review](../pr-review/README.md#2-trust-this-workflow).

## Other inputs

`run.ts` also drafts from notes another job collected. Set `CHANGELOG_NOTES` to a file of notes, `CHANGELOG_PROMPT` to the prompt Pi follows, and `CHANGELOG_ENTRY` to the file the entry is written to. An empty notes file ends the run with no entry. Only a `.md` entry is checked for a title and a description; check other formats in the job that uses them.
