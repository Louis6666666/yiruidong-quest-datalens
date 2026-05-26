#!/usr/bin/env bash
# Watchdog: auto-clear .debug-pause file so backfill runs autonomously.
# SCRAPER_DEBUG_PAUSE_ON_ERROR is true in the current process but false in .env;
# the next server restart will pick up false. Until then, auto-clear any pauses
# so the 4-product backfill doesn't get stuck.

PAUSE_FILE="/Users/xutailang/Projects/quest-datalens/data/.debug-pause"
LOG="/Users/xutailang/Projects/quest-datalens/data/logs/watchdog-pause.log"

mkdir -p "$(dirname "$LOG")"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] watchdog started" >> "$LOG"

while true; do
  if [ -f "$PAUSE_FILE" ]; then
    CONTEXT=$(cat "$PAUSE_FILE" 2>/dev/null)
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] AUTO-CLEARED pause: $CONTEXT" >> "$LOG"
    rm -f "$PAUSE_FILE"
  fi
  sleep 5
done
