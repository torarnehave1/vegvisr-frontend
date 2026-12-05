#!/usr/bin/env bash
# expect-http.sh — post-deploy live check that waits out the edge rollout.
#
#   scripts/expect-http.sh <pattern> <url> [extra curl args...]
#
# <pattern> is a shell glob matched against the HTTP status: 200, 401, 426, or [1-4]?? for
# "answers, and not with a 5xx". Tries up to EXPECT_TRIES times (default 7), EXPECT_SLEEP seconds
# apart (default 10), so about a minute.
#
# WHY (2026-12-05): right after `wrangler deploy` the edge can still serve the PREVIOUS version for
# a few seconds. deploy-api-worker run 47352643982 checked /list-r2-images 4 s after the upload,
# got the old code's 200, and failed a deploy that had in fact gone out correctly. One-shot checks
# report a good deploy as FAILED; a check that keeps failing for a minute is a real failure.
set -u
PATTERN="$1"; URL="$2"; shift 2
TRIES="${EXPECT_TRIES:-7}"; PAUSE="${EXPECT_SLEEP:-10}"
code=000
for i in $(seq 1 "$TRIES"); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" "$URL" || true)
  # shellcheck disable=SC2254 — the pattern is meant to be a glob
  case "$code" in
    $PATTERN) echo "ok    $URL → HTTP $code (attempt $i)"; exit 0 ;;
  esac
  echo "wait  $URL → HTTP $code, expected $PATTERN (attempt $i/$TRIES)"
  [ "$i" -lt "$TRIES" ] && sleep "$PAUSE"
done
echo "::error::$URL answered HTTP $code after $TRIES attempts (expected $PATTERN)"
exit 1
