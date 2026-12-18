#!/bin/bash
# Docker marks a container whose process has hung as unhealthy but never
# restarts it. This ends the process, and the restart policy starts it again.

MAX_FAILURES=10
# Docker empties /dev/shm whenever the container starts.
FAILURES_FILE=/dev/shm/healthcheck-failures

# Bounded: a log driver that stops reading blocks writes to the container's
# output, and this must still alert and restart.
log() {
  timeout 1 tee /proc/1/fd/1 <<<"$1" >/dev/null
}

if curl -fsS --max-time 10 http://localhost:3000/health; then
  echo 0 >"$FAILURES_FILE"
  exit 0
fi

# Never healthy since it started: still starting, or a one-off command such as
# a migration, which has no server to answer.
[ -f "$FAILURES_FILE" ] || exit 1

failures=$(($(<"$FAILURES_FILE") + 1))
echo "$failures" >"$FAILURES_FILE"
[ "$failures" -ge "$MAX_FAILURES" ] || exit 1

service=$(tr '\0' '\n' </proc/1/cmdline | tail -n 1)
message="Restarting $service (container $HOSTNAME): $failures health checks in a row failed"
log "$message"

if [ -n "$SLACK_WEBHOOK_URL" ]; then
  curl -fsS --max-time 5 -H 'Content-Type: application/json' \
    -d "{\"text\":\"$message\"}" "$SLACK_WEBHOOK_URL" >/dev/null ||
    log 'Could not post the restart to Slack'
fi

# -1 is every process in the container except PID 1 (yarn), which exits once
# the server it runs is gone.
kill -TERM -1
sleep 10
kill -KILL -1
exit 1
