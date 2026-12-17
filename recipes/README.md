# Beachside recipes

Self-contained, runnable automation built on Beachside. Each directory under `recipes/` is an independent package with its own `package.json`, customizable prompt or configuration, offline unit tests (`bun test`), and matching GitHub Actions workflow under `.github/workflows/`.

| Recipe                                 | What it does                                                                                             | Provider    | Agent / Tool              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------- | ------------------------- |
| [`test-pruner`](test-pruner/)          | Weekly cron job that audits recent test files, removes clearly pointless tests, and verifies the suite.  | boxd        | `vercel-labs/fx`          |
| [`dependabot-batch`](dependabot-batch/)| Daily cron job that merges open Dependabot PRs into one PR, resolving conflicts and bisecting failures.  | Upstash Box | Pi                        |
| [`exe-dev-runner`](exe-dev-runner/)    | Provisions and rotates GitHub Actions self-hosted runner VMs on exe.dev that dispatch tests to Beachside.| exe.dev     | GitHub Runner + Beachside |

## Customizing for your repository

Every recipe keeps its behavior configurable through environment variables and editable `PROMPT.md` files (where an agent is involved), so you can run the same script across repositories with minimal changes:

1. Copy the recipe folder you want into your repository and install its dependencies from npm (`beachside`, the provider package, and `@beachside/credential-client` when using the broker).
2. Copy its workflow from `.github/workflows/` and drop the `bun run build:packages` step (that step only builds workspace packages inside this monorepo).
3. Edit `PROMPT.md` (or point `*_PROMPT` at your own file) and set the test command / gateway variables for your stack.

## Running offline tests

From the repository root:

```sh
bun test recipes
```

Each recipe's tests use scripted sandboxes and make no live provider, broker, GitHub or model calls.
