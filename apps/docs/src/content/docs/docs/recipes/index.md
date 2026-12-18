---
title: Recipes
description: Add a Pi pull request reviewer or a daily code cleanup job to your repository with one GitHub Actions workflow.
---

## Add an agent to your repository

Pick a workflow, add two GitHub Actions secrets and copy the file into `.github/workflows/`. GitHub supplies the token. The open-source Beachside CLI starts a fresh sandbox for each run and removes it afterwards. You don't need a Beachside account.

| Recipe                                                   | What the agent does                                                                                | Workflow                                                                                                         |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [Review pull requests with Pi](/docs/recipes/pr-review/) | When a teammate opens a PR, Pi reads the diff and posts a review.                                  | [pi-review.yml](https://github.com/beachside-compute/beachside/blob/main/examples/recipes/pi-review.yml)         |
| [Daily Code Gardener](/docs/recipes/code-gardener/)      | Each morning, fx looks for a stale comment or duplicate test and opens a draft PR if it finds one. | [code-gardener.yml](https://github.com/beachside-compute/beachside/blob/main/examples/recipes/code-gardener.yml) |

The prompt is in the workflow. Edit `TASK` to change what the agent does.

## More examples

- [Trace a Pi run](/docs/recipes/pi-tracing/) on your machine or in a boxd sandbox.
- [Run OpenCode](/docs/recipes/opencode/) in Daytona or E2B and read back the file it edits.
- [Triage GitHub issues](https://github.com/beachside-compute/beachside/blob/main/examples/github-maintenance/TRIAGE.md) when someone adds the `research` label.
- [Review PRs with a credential broker](/docs/recipes/pr-review/#use-a-credential-broker) to keep long-lived model keys out of sandboxes.
