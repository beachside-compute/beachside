#!/usr/bin/env bash
# Reuses a passing pull_request CI run when a push to main has the exact same git tree
# that PR CI already verified in full. Any API error or mismatch falls back to verified=false.
set -euo pipefail

find_verified_run() {
  local tree pr_head run run_id attempt artifact
  tree=$(git rev-parse 'HEAD^{tree}') || return 1
  pr_head=$(gh api "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/pulls" |
    jq -r --arg base "$GITHUB_REF_NAME" '
      map(select(.merged_at != null and .base.ref == $base))
      | first | .head.sha // empty') || return 1
  [[ -n "$pr_head" ]] || return 1

  # GitHub's workflow_runs API populates `head_sha` with the PR head commit (not refs/pull/N/merge),
  # while the `verified-tree` artifact records `HEAD^{tree}` of the merge commit that CI tested.
  run=$(gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
    -f event=pull_request -f status=success -f head_sha="$pr_head" -F per_page=1 |
    jq -r --arg head "$pr_head" --arg repo "$GITHUB_REPOSITORY" '
      .workflow_runs[]
      | select(
          .head_sha == $head and
          .event == "pull_request" and
          .conclusion == "success" and
          (.head_repository.full_name // "") == $repo
        )
      | [.id, .run_attempt] | @tsv') || return 1
  read -r run_id attempt <<< "$run"
  [[ "$run_id" =~ ^[0-9]+$ && "$attempt" =~ ^[0-9]+$ ]] || return 1

  artifact="verified-tree-$attempt-$tree"
  gh api --method GET "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts" -f name="$artifact" |
    jq -e --arg name "$artifact" 'any(.artifacts[]; .name == $name and .expired == false)' >/dev/null ||
    return 1
  echo "$run_id"
}

if run_id=$(find_verified_run); then
  echo "::notice::Reusing verification from PR CI run $run_id."
  echo "verified=true" >> "$GITHUB_OUTPUT"
else
  echo "::notice::No matching verification from PR CI. Running full verification."
  echo "verified=false" >> "$GITHUB_OUTPUT"
fi
