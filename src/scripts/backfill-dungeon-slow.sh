#!/bin/bash
# Slow backfill for remaining Dungeon history data
# Runs 5 weeks per batch with 30s delay between weeks to avoid rate limiting
# Waits 2 minutes between batches for extra cooldown

PRODUCTS='["6743334779111805","7766928490091147"]'
API="http://localhost:4001/api/scrape/backfill"
LOG="/tmp/backfill-dungeon-slow.log"

echo "$(date '+%Y-%m-%d %H:%M:%S') === Slow backfill started ===" | tee "$LOG"

# 3 batches of 5 weeks each to cover 2025-09-01 ~ 2025-12-14
declare -a STARTS=("2025-09-01" "2025-10-06" "2025-11-10")
declare -a ENDS=(  "2025-10-05" "2025-11-09" "2025-12-14")

for i in "${!STARTS[@]}"; do
  BATCH=$((i + 1))
  START="${STARTS[$i]}"
  END="${ENDS[$i]}"

  echo "" | tee -a "$LOG"
  echo "$(date '+%Y-%m-%d %H:%M:%S') --- Batch $BATCH/3: $START ~ $END ---" | tee -a "$LOG"

  HTTP_CODE=$(curl -s -o /tmp/backfill-batch-response.json -w "%{http_code}" \
    -X POST "$API" \
    -H 'Content-Type: application/json' \
    -d "{
      \"startDate\": \"$START\",
      \"endDate\": \"$END\",
      \"productIds\": $PRODUCTS,
      \"delayBetweenWeeksMs\": 30000
    }" 2>&1)

  echo "$(date '+%Y-%m-%d %H:%M:%S') Batch $BATCH HTTP $HTTP_CODE" | tee -a "$LOG"

  # Check DB coverage
  COVERAGE=$(sqlite3 /Users/xutailang/Projects/quest-datalens/data/datalens.sqlite "
    SELECT p.name || ': ' || COUNT(*) || ' weeks'
    FROM panel_engagement e JOIN products p ON p.id=e.product_id
    WHERE p.name LIKE '%ungeon%'
    GROUP BY p.id
  " 2>&1)
  echo "$(date '+%Y-%m-%d %H:%M:%S') DB coverage: $COVERAGE" | tee -a "$LOG"

  # 2 minute cooldown between batches
  if [ $BATCH -lt 3 ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') Cooling down 2 minutes..." | tee -a "$LOG"
    sleep 120
  fi
done

echo "" | tee -a "$LOG"
echo "$(date '+%Y-%m-%d %H:%M:%S') === Slow backfill complete ===" | tee -a "$LOG"
sqlite3 /Users/xutailang/Projects/quest-datalens/data/datalens.sqlite "
SELECT p.name, p.product_type,
  (SELECT MIN(snapshot_date) FROM panel_engagement WHERE product_id=p.id) as earliest,
  (SELECT MAX(snapshot_date) FROM panel_engagement WHERE product_id=p.id) as latest,
  (SELECT COUNT(*) FROM panel_engagement WHERE product_id=p.id) as total_weeks
FROM products p WHERE p.name LIKE '%ungeon%'
" 2>&1 | tee -a "$LOG"
