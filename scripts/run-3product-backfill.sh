#!/usr/bin/env bash
# Sequential full-backfill for 3 new products: Room Escape, Fitness Free, Escape Free.
# Fix vs previous script:
#   - 90s grace wait after fire before first poll (avoids ScrapingWorker mutex race)
#   - If a product finishes in < 60s (race condition signature), wait 60s and retry once
#   - poll every 2 minutes; no operator confirmation needed

set -euo pipefail

BASE_URL="http://localhost:4001"
COOKIE_FILE="/tmp/qdcookie.txt"
START_DATE="2024-11-04"
LOG="data/logs/3product-backfill-$(date +%Y%m%d-%H%M%S).log"
mkdir -p data/logs

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

re_login() {
  log "Re-logging in as script-bot..."
  curl -s -c "$COOKIE_FILE" -X POST "$BASE_URL/api/users/login" \
    -H 'Content-Type: application/json' \
    -d '{"email":"script-bot@local","password":"0471dc8bd673e62681f73298916d0420cf27a069f0a3ca52"}' \
    >> "$LOG" 2>&1
  log "Re-login done."
}

fire_backfill() {
  local product_id="$1"
  local product_name="$2"
  log "=== Firing full-backfill: $product_name ($product_id) ==="
  local resp
  resp=$(curl -s -b "$COOKIE_FILE" -X POST "$BASE_URL/api/scrape/full-backfill" \
    -H 'Content-Type: application/json' \
    -d "{\"productId\":\"$product_id\",\"startDate\":\"$START_DATE\"}")
  local ok
  ok=$(echo "$resp" | python3 -c "import sys,json; print(json.load(sys.stdin).get('ok',False))" 2>/dev/null || echo "False")
  log "Fire response ok=$ok"
  if [ "$ok" != "True" ]; then
    log "ERROR: fire rejected: $resp"
    return 1
  fi
}

get_status() {
  local product_id="$1"
  curl -s -b "$COOKIE_FILE" "$BASE_URL/api/scrape/full-backfill/$product_id/progress" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('data',{}).get('status','unknown'))" 2>/dev/null \
    || echo "unknown"
}

get_elapsed_s() {
  local product_id="$1"
  curl -s -b "$COOKIE_FILE" "$BASE_URL/api/scrape/full-backfill/$product_id/progress" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(round(d.get('data',{}).get('elapsedMs',0)/1000))" 2>/dev/null \
    || echo "0"
}

wait_until_done() {
  local product_id="$1"
  local product_name="$2"

  log "Waiting 90s for worker to initialise..."
  sleep 90

  log "Polling $product_name progress every 2 minutes..."
  while true; do
    local status
    status=$(get_status "$product_id")
    log "$product_name status: $status"
    case "$status" in
      completed|failed|partial)
        local elapsed
        elapsed=$(get_elapsed_s "$product_id")
        log "=== $product_name finished: status=$status elapsed=${elapsed}s ==="
        # Race condition signature: done in < 60s → retry once
        if [ "$elapsed" -lt 60 ] && [ "$status" = "failed" ]; then
          log "Elapsed < 60s + failed → race condition likely. Waiting 90s then retrying..."
          sleep 90
          re_login
          if fire_backfill "$product_id" "$product_name"; then
            sleep 90
            log "Retry poll started..."
            continue
          else
            log "Retry fire also failed. Giving up on $product_name."
            return 1
          fi
        fi
        return 0
        ;;
    esac
    sleep 120
  done
}

run_product() {
  local product_id="$1"
  local product_name="$2"
  re_login
  fire_backfill "$product_id" "$product_name" || { log "FATAL: could not fire $product_name"; return 1; }
  wait_until_done "$product_id" "$product_name"
}

log "====== 3-product sequential backfill start ======"
log "Products: Room Escape → Fitness Free → Escape Free"
log "Logs: $LOG"

run_product "8790343097672718"  "Room Escape"
run_product "6726707740760941"  "Fitness Free"
run_product "24467240542922395" "Escape Free"

log "====== All 3 products done ======"
