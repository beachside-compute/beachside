#!/usr/bin/env bash
set -euo pipefail

fixtures=$(mktemp -d)
trap 'rm -rf "$fixtures"' EXIT
export PATH="$fixtures:$PATH"
export GITHUB_REPOSITORY=beachside-compute/beachside GITHUB_REF_NAME=main GITHUB_SHA=merged
export GITHUB_OUTPUT="$fixtures/output"
export TEST_TREE
TEST_TREE=$(git rev-parse 'HEAD^{tree}')

cat > "$fixtures/gh" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'api repos/beachside-compute/beachside/commits/merged/pulls')
    case "$SCENARIO" in
      api-failure) exit 1 ;;
      direct-push) echo '[]' ;;
      *) echo '[{"merged_at":"2026-12-03T00:00:00Z","base":{"ref":"main"},"head":{"sha":"pr-head"}}]' ;;
    esac
    ;;
  'api --method GET repos/beachside-compute/beachside/actions/workflows/ci.yml/runs -f event=pull_request -f status=success -f head_sha=pr-head -F per_page=1')
    case "$SCENARIO" in
      no-ci) echo '{"workflow_runs":[]}' ;;
      failed-ci) echo '{"workflow_runs":[{"head_sha":"pr-head","event":"pull_request","conclusion":"failure","head_repository":{"full_name":"beachside-compute/beachside"},"id":42,"run_attempt":2}]}' ;;
      fork-pr) echo '{"workflow_runs":[{"head_sha":"pr-head","event":"pull_request","conclusion":"success","head_repository":{"full_name":"someone/beachside"},"id":42,"run_attempt":2}]}' ;;
      *) echo '{"workflow_runs":[{"head_sha":"pr-head","event":"pull_request","conclusion":"success","head_repository":{"full_name":"beachside-compute/beachside"},"id":42,"run_attempt":2}]}' ;;
    esac
    ;;
  "api --method GET repos/beachside-compute/beachside/actions/runs/42/artifacts -f name=verified-tree-2-$TEST_TREE")
    case "$SCENARIO" in
      old-tree) echo '{"artifacts":[{"name":"verified-tree-2-old","expired":false}]}' ;;
      old-attempt) printf '{"artifacts":[{"name":"verified-tree-1-%s","expired":false}]}\n' "$TEST_TREE" ;;
      missing-record) echo '{"artifacts":[]}' ;;
      expired-record) printf '{"artifacts":[{"name":"verified-tree-2-%s","expired":true}]}\n' "$TEST_TREE" ;;
      matching-tree) printf '{"artifacts":[{"name":"verified-tree-2-%s","expired":false}]}\n' "$TEST_TREE" ;;
      *) exit 2 ;;
    esac
    ;;
  *) exit 2 ;;
esac
BASH
chmod +x "$fixtures/gh"

for scenario in matching-tree old-tree old-attempt missing-record expired-record no-ci failed-ci fork-pr direct-push api-failure; do
  expected=false
  if [[ "$scenario" == matching-tree ]]; then
    expected=true
  fi
  : > "$GITHUB_OUTPUT"
  SCENARIO=$scenario bash .github/scripts/find-pr-verification.sh >/dev/null
  if [[ "$(cat "$GITHUB_OUTPUT")" != "verified=$expected" ]]; then
    echo "Unexpected verification result for $scenario" >&2
    exit 1
  fi
done

echo "PR verification fixtures passed"
