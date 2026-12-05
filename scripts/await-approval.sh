#!/usr/bin/env bash
# await-approval.sh — after a push, wait for the gated deploy workflows it started and print the
# one link the owner needs: the run to approve. Run by the assistant in the background after every
# push that touches a gated worker, so the report ends with a link instead of "approve in Actions"
# (architect decision 2026-12-05).
#
#   scripts/await-approval.sh            # runs for HEAD
#   scripts/await-approval.sh <sha>
#
# For each deploy-*.yml run on that commit it prints exactly one line:
#   APPROVE   <workflow>  <run url>   tests passed, waiting for the owner's approval
#   FAILED    <workflow>  <run url>   followed by the tail of the failing log
#   DEPLOYED  <workflow>  <run url>   already approved and finished
#   CANCELLED <workflow>  <run url>
# Exit 0 when every run reached the gate or finished cleanly, 1 when any failed, 2 on timeout.
set -u
cd "$(git rev-parse --show-toplevel)"
SHA=$(git rev-parse "${1:-HEAD}")
REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
DEADLINE=$(( $(date +%s) + ${AWAIT_TIMEOUT:-1500} ))

list_runs() {
  gh api "repos/$REPO/actions/runs?head_sha=$SHA&per_page=50" \
    --jq '.workflow_runs[] | select(.path | test("deploy-[^/]*\\.yml$")) | "\(.id)\t\(.name)\t\(.html_url)"'
}

# A push registers its runs within seconds; give GitHub up to 60 s to show them.
RUNS=""
for _ in $(seq 1 12); do
  RUNS=$(list_runs 2>/dev/null)
  [ -n "$RUNS" ] && break
  sleep 5
done
if [ -z "$RUNS" ]; then
  echo "NONE      no gated deploy workflow was started by ${SHA:0:7}"
  exit 0
fi
sleep 5; RUNS=$(list_runs)   # pick up runs that registered a moment later

DONE=" "
RC=0
while :; do
  PENDING=0
  while IFS=$'\t' read -r id name url; do
    case "$DONE" in *" $id "*) continue ;; esac
    J=$(gh api "repos/$REPO/actions/runs/$id" --jq '"\(.status) \(.conclusion // "")"')
    RSTATUS=${J% *}; RCONC=${J#* }
    DEPLOY=$(gh api "repos/$REPO/actions/runs/$id/jobs" \
      --jq '[.jobs[] | select(.name == "deploy") | .status][0] // ""')
    FAILJOB=$(gh api "repos/$REPO/actions/runs/$id/jobs" \
      --jq '[.jobs[] | select(.conclusion == "failure") | .name][0] // ""')
    if [ -n "$FAILJOB" ] || [ "$RCONC" = "failure" ]; then
      echo "FAILED    $name  $url  (job: ${FAILJOB:-?})"
      gh run view "$id" --log-failed 2>/dev/null | tail -25 | sed 's/^/          /'
      DONE="$DONE$id "; RC=1
    elif [ "$RSTATUS" = "completed" ]; then
      case "$RCONC" in
        success)   echo "DEPLOYED  $name  $url" ;;
        cancelled) echo "CANCELLED $name  $url" ;;
        *)         echo "$(echo "$RCONC" | tr a-z A-Z)  $name  $url" ;;
      esac
      DONE="$DONE$id "
    elif [ "$DEPLOY" = "waiting" ]; then
      echo "APPROVE   $name  $url"
      DONE="$DONE$id "
    else
      PENDING=1
    fi
  done <<< "$RUNS"
  [ "$PENDING" = 0 ] && exit "$RC"
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then
    echo "TIMEOUT   runs still not at the approval gate after ${AWAIT_TIMEOUT:-1500}s"
    exit 2
  fi
  sleep 10
done
