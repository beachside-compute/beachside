---
title: Agent skills
description: Install Beachside skills so coding agents can drive sandboxes with the CLI (local or Beachside Cloud) and build apps with the TypeScript SDK.
---

Choose the skill for the work you want your agent to do.

| Skill               | Use it for                                                                                                                                                                                    | Install                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `beachside-cli`     | Drive sandboxes from the shell with `beachside`—locally or with Beachside Cloud (orgs, shared profiles/setups/env sets, hosted broker grants), JSON output, exit codes, and failure recovery. | `beachside skill setup`                                                   |
| `beachside`         | Write Node.js or Bun application code with the `beachside` TypeScript SDK and `@beachside/<provider>` adapters.                                                                               | `npx skills add beachside-compute/beachside --skill beachside -g`         |
| `beachside-recipes` | Install, adapt and verify editable examples such as [PR review](/docs/recipes/pr-review/).                                                                                                    | `npx skills add beachside-compute/beachside --skill beachside-recipes -g` |

## Use the CLI (local or Beachside Cloud)

Ask your agent to read [`https://beachside.run/setup.md`](https://beachside.run/setup.md) to install and configure Beachside locally, or install `@beachside/cli` and run `beachside skill setup` yourself:

```sh
npm install -g @beachside/cli
beachside skill setup            # for you, in every project
beachside skill setup --project  # for this repository only
beachside skill status           # where it is installed, and whether it is current
beachside skill remove           # remove what setup installed
```

`beachside skill setup` writes a short stub into `.agents/skills/beachside-cli/` (read by Codex, OpenCode, Pi, Antigravity, Cursor, and most other skill-aware agents) and `.claude/skills/beachside-cli/` when Claude Code is detected (`CLAUDE_CONFIG_DIR` is honored). The stub tells the agent to run `beachside skill`, so once the stub is installed, CLI upgrades keep the guide current with no rerun (full-guide copies written by older CLIs show as `outdated` in `beachside skill status` until you run `beachside skill setup` once).

- Pass `--agent claude|codex|opencode|pi` to target specific agents, or `--dry-run` to preview changes.
- Setup and remove never touch a `beachside-cli` skill installed another way; pass `--force` to replace one.

## Build with the TypeScript SDK

When your agent is writing TypeScript application code that imports `beachside` and a provider adapter, install the `beachside` skill with the [`skills`](https://github.com/vercel-labs/skills) installer:

```sh
npx skills add beachside-compute/beachside --skill beachside -g
```

`-g` installs the skill for your user; omit it to install into the current repository so teammates share it. For agents without a skill system, copy [`skills/beachside/SKILL.md`](https://github.com/beachside-compute/beachside/blob/main/skills/beachside/SKILL.md) into project instructions or paste the [SDK prompt](/docs/agents/build-with-sdk/).

## Install and change a recipe

With [the recipe skill](https://github.com/beachside-compute/beachside/blob/main/skills/beachside-recipes/SKILL.md) installed, ask your agent “Use Beachside to have Pi [investigate GitHub issues](/docs/recipes/issue-triager/) when I add the research label.” It can also install a [PR reviewer](/docs/recipes/pr-review/) or a [daily Code Gardener](/docs/recipes/code-gardener/). Each starts with one editable workflow.

To customize a recipe, try “Also review new commits.” If you already use a broker, tell the agent “Use Beachside to install PR review. I added an OpenRouter key to the credential broker.” See [how to give Pi a temporary grant](/docs/recipes/cloud/).

## Reading docs as Markdown

Agents can read every Beachside documentation page as Markdown. [`/llms.txt`](https://beachside.run/llms.txt) lists every page, and each page is available with `.md` in place of its trailing slash (for example `https://beachside.run/docs/agents/skills.md`).

## Credentials and cleanup

Beachside skills never store credentials. The SDK skill reads keys from environment variables. The CLI skill uses your configured profiles and secret references. The recipe skill checks for existing access and leaves secret entry to you. Live sandboxes cost money. Verify that temporary machines were destroyed and investigate unknown outcomes before repeating an operation.

## Contributor and self-hosting skills

- **Writing a provider adapter:** Install `add-provider` in your adapter repo (`npx skills add beachside-compute/beachside --skill add-provider`) or follow [Write an adapter](/docs/guides/write-an-adapter/) and the [provider integration prompt](/docs/agents/build-a-provider/).
- **Self-hosting a credential broker:** If you deploy your own broker instead of using Beachside Cloud's hosted broker, the [credential broker](/docs/credential-broker/) repository ships `broker-setup` and `broker-grants` (`npx skills add beachside-compute/credential-broker --skill broker-setup --skill broker-grants`). `broker-setup` never runs `deploy:setup`, prints `.env.deploy`, or pipes upstream keys; `broker-grants` keeps grant tokens in variables and out of agent output.
