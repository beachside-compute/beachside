---
description: Safely check out a net-new provider PR and review it for Beachside completeness, native fidelity, and correctness
agent: code
---

Review a pull request that adds a net-new sandbox provider to Beachside. Arguments: `$ARGUMENTS`

## Invocation

- Require a PR number or GitHub PR URL as the first positional argument, for example `/review-provider-pr 174` or `/review-provider-pr https://github.com/pandemicsyn/beachside/pull/174`.
- Accept numbers only as positive integers. Accept URLs only as `https://github.com/<owner>/<repository>/pull/<number>` with an optional trailing slash or query/fragment.
- If the argument is missing or invalid, stop with a concise usage message.
- This is a read-only review. Do not modify code, commit, push, publish, or post GitHub comments.

## PR discovery and safe checkout

1. Use `gh` for PR metadata: canonical URL, title, state, draft status, base/head refs, head repo, head SHA.
2. When given a URL, verify `<owner>/<repository>` matches a configured git remote (HTTPS or SSH, case-insensitive, trailing `.git` allowed). Stop if it does not.
3. Inspect the current branch, `git status`, and untracked files. Never discard, overwrite, stash, commit, or alter existing local work to check out the PR.
4. If the working tree is dirty and the PR head is not already checked out, stop and use the `question` tool to request one explicit user decision. Recommend stopping without changing branches.
5. If not already at the PR head, use `gh pr checkout`. Then verify `HEAD` equals the PR head SHA; stop on mismatch.
6. Audit the full merge-base diff from the actual base ref to the head SHA.

## Review procedure

Load and follow the `review-provider-pr` skill from `.agents/skills/review-provider-pr/SKILL.md` exactly. In particular:

- Read `.agents/skills/add-provider/SKILL.md`, `packages/adapter/src/index.ts`, the capability checklist, the snapshots and recovery guides in `apps/docs/src/content/docs/docs/guides/`, and `AGENTS.md`.
- Read the linked provider research issue, the provider's official docs, and the exact pinned native SDK version before judging native calls.
- Build the completeness coverage table and the native-mapping table.
- Treat the PR description as unverified; match every claim to code and provider evidence.
- Never make live provider calls, allocate paid resources, publish, or deploy.
- If the working tree is clean, you may run the provider's focused offline tests and `bun run check`; report exactly what ran.

## Output

Return one consolidated review containing:

- PR number, title, URL, base/head refs, audited head SHA, and whether a checkout occurred.
- Overall verdict: ready / ready-with-fixes / not-ready.
- Completeness coverage table with status and evidence for every surface.
- Native-mapping table: operation → adapter code → native call → provider evidence → verdict.
- Findings grouped `must-fix` then `suggested/nit`, each with `file:line`, the violated Beachside contract or provider behavior with citation, impact, and a concrete fix.
- Verification performed and not performed, plus any divergences from the research issue.
- State that no review comments were posted.
