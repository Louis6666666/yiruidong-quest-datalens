#!/usr/bin/env bash
# Sequential full-backfill for 4 new products.
# Each product fires only after the previous one reaches completed/failed/partial status.
# Progress is logged to data/full_backfill/

set -euo pipefail

BASE_URL="http://localhost:4001"
COOKIE_FILE="/tmp/qdcookie.txt"
START_DATE="2024-11-04"
LOG_FILE="data/logs/4product-backfill-$(date +%Y%m%d-%H%M%S).log"

mkdir -p data/logs

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"; }

fire_backfill() {
  local product_id="$1"
  local product_name="$2"
  log "=== Firing full-backfill: $product_name ($product_id) ==="
  local resp
  resp=$(curl -s -b "$COOKIE_FILE" -X POST "$BASE_URL/api/scrape/full-backfill" \
    -H 'Content-Type: application/json' \
    -d "{\"productId\":\"$product_id\",\"startDate\":\"$START_DATE\"}")
  log "Fire response: $resp"
}

wait_until_done() {
  local product_id="$1"
  local product_name="$2"
  log "Polling progress for $product_name..."
  while true; do
    local prog
    prog=$(curl -s -b "$COOKIE_FILE" "$BASE_URL/api/scrape/full-backfill/$product_id/progress" 2>/dev/null)
    local status
    status=$(echo "$prog" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('data',{}).get('status','unknown'))" 2>/dev/null || echo "unknown")
    log "$product_name status: $status"
    case "$status" in
      completed|failed|partial)
        log "=== $product_name finished with status: $status ==="
        echo "$prog" >> "$LOG_FILE"
        break
        ;;
    esac
    sleep 120  # poll every 2 minutes
  done
}

run_product() {
  local product_id="$1"
  local product_name="$2"
  fire_backfill "$product_id" "$product_name"
  wait_until_done "$product_id" "$product_name"
}

log "Starting 4-product sequential backfill. Logs: $LOG_FILE"

run_product "5570284493072465"  "BOXING FITNESS"
run_product "8790343097672718"  "Room Escape"
run_product "6726707740760941"  "Fitness Free"
run_product "24467240542922395" "Escape Free"

log "All 4 products completed."
