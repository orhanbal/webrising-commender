#!/bin/sh
# Demo device entrypoint (MR-09): fresh sample data, enroll once, run until
# the nightly reset, exit. Docker's restart policy starts the next day.
set -eu
CONFIG=${STATE_DIR:-/state}/agent.json
DATA=${DATA_DIR:-/srv/demo}
SEED=${SEED_DIR:-/opt/demo-seed}

# 1. Fresh sample data on every start (yesterday's changes are gone).
find "$DATA" -mindepth 1 -delete 2>/dev/null || true
cp -R "$SEED/." "$DATA/"
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
sed -i "s/@STARTED@/$now/g" "$DATA/logs/app.log" "$DATA/logs/deploy.log"

# 2. Enroll once with a single-use pairing code from the review workspace.
if [ ! -s "$CONFIG" ]; then
  : "${CONTROL_URL:?CONTROL_URL is required for the first start}"
  : "${PAIRING_CODE:?PAIRING_CODE is required for the first start (scripts: review-account)}"
  webrising-commender --config "$CONFIG" enroll \
    --control-url "$CONTROL_URL" --pairing-code "$PAIRING_CODE" \
    --name "${DEVICE_NAME:-demo-server}" --allowed-root "$DATA"
  chmod 600 "$CONFIG"
fi
# Device-local ceilings, re-applied on every start: output masking on, root off.
webrising-commender --config "$CONFIG" capabilities --redact-output on --allow-root off >/dev/null

# 3. Run until the next reset hour (UTC), then exit for a clean restart.
hour=${DEMO_RESET_HOUR_UTC:-3}
nows=$(date -u +%s)
next=$(date -u -d "today ${hour}:00" +%s)
[ "$next" -gt "$nows" ] || next=$(date -u -d "tomorrow ${hour}:00" +%s)
exec timeout --signal=TERM --kill-after=30s "$((next - nows))" webrising-commender --config "$CONFIG" run
