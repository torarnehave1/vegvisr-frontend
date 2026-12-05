#!/usr/bin/env bash
# cancel-superseded-deploys.sh — run by the `supersede` job of each deploy-*.yml workflow.
#
# WHY (architect decision 2026-12-05): a deploy run waiting for the owner's approval held its
# workflow's concurrency slot, so the next push's run sat "pending" behind it and never reached
# the approval gate. The owner had to find and cancel the stale run by hand.
#
# WHAT: cancels every OLDER, unfinished run of the same workflow on the same branch whose `deploy`
# job has not started deploying. The newer run is built from a later commit on that branch, so it
# deploys everything the older one would have. A deploy that is already running, or finished, is
# never touched.
#
# NOT FOR deploy-mcp-workers.yml: that workflow deploys only the workers changed in its own push,
# so an older run is not contained in a newer one there.
#
# DRY_RUN=1 prints what would be cancelled and cancels nothing (for testing from a laptop).
#
# Never fails the run: a GitHub API hiccup only means a stale run stays, which is today's behaviour.
set -u

REPO="${GITHUB_REPOSITORY:?}"
RUN_ID="${GITHUB_RUN_ID:?}"
RUN_NUMBER="${GITHUB_RUN_NUMBER:?}"
BRANCH="${GITHUB_REF_NAME:?}"

warn() { echo "::warning::$*"; }

WF_ID=$(gh api "repos/$REPO/actions/runs/$RUN_ID" --jq '.workflow_id' 2>/dev/null) \
  || { warn "could not read this run; nothing cancelled"; exit 0; }

OLDER=$(gh api "repos/$REPO/actions/workflows/$WF_ID/runs?branch=$BRANCH&per_page=50" \
  --jq ".workflow_runs[] | select(.status != \"completed\" and .run_number < $RUN_NUMBER) | .id" 2>/dev/null) \
  || { warn "could not list runs; nothing cancelled"; exit 0; }

if [ -z "$OLDER" ]; then
  echo "No older unfinished run of this workflow on $BRANCH."
  exit 0
fi

for id in $OLDER; do
  DEPLOY_STATUS=$(gh api "repos/$REPO/actions/runs/$id/jobs" \
    --jq '[.jobs[] | select(.name == "deploy") | .status][0] // "not-started"' 2>/dev/null) \
    || { warn "run $id: could not read its jobs; left alone"; continue; }
  case "$DEPLOY_STATUS" in
    in_progress|completed)
      echo "run $id: deploy job is $DEPLOY_STATUS — left alone" ;;
    *)
      if [ "${DRY_RUN:-}" = "1" ]; then
        echo "run $id: WOULD cancel (deploy job is $DEPLOY_STATUS) — dry run"
      elif gh api -X POST "repos/$REPO/actions/runs/$id/cancel" >/dev/null 2>&1; then
        echo "run $id: cancelled (deploy job was $DEPLOY_STATUS; superseded by run $RUN_ID)"
      else
        warn "run $id: cancel refused; left alone"
      fi ;;
  esac
done
exit 0
