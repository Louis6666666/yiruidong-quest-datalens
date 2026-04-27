#!/bin/bash
# Backfill remaining batches (2-6) for 2 Dungeon products
# Batch 1 is already running via curl, this picks up from Batch 2
# Progress logged to /tmp/backfill-dungeon-progress.log

PRODUCTS='["6743334779111805","7766928490091147"]'
API="http://localhost:4001/api/scrape/backfill"
LOG="/tmp/backfill-dungeon-progress.log"

echo "$(date '+%Y-%m-%d %H:%M:%S') === Dungeon history backfill (Batch 2-6) started ===" | tee "$LOG"

# Batches 2-6 only (Batch 1 already in progress)
declare -a STARTS=("2025-01-13" "2025-03-24" "2025-06-02" "2025-08-11" "2025-10-20")
declare -a ENDS=(  "2025-03-23" "2025-06-01" "2025-08-10" "2025-10-19" "2025-12-14")

for i in "${!STARTS[@]}"; do
  BATCH=$((i + 2))
  START="${STARTS[$i]}"
  END="${ENDS[$i]}"

  echo "" | tee -a "$LOG"
  echo "$(date '+%Y-%m-%d %H:%M:%S') --- Batch $BATCH: $START ~ $END ---" | tee -a "$LOG"

  RESPONSE=$(curl -s -X POST "$API" \
    -H 'Content-Type: application/json' \
    -d "{
      \"startDate\": \"$START\",
      \"endDate\": \"$END\",
      \"productIds\": $PRODUCTS,
      \"delayBetweenWeeksMs\": 5000
    }" 2>&1)

  # Extract summary
  OK=$(echo "$RESPONSE" | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
    weeks = d.get('totalWeeks', 0)
    success = sum(1 for w in d.get('summary',[]) for p in w.get('products',[]) if all(pan.get('success') for pan in p.get('panels',[])))
    total = sum(len(w.get('products',[])) for w in d.get('summary',[]))
    print(f'Weeks: {weeks}, Products OK: {success}/{total}')
except:
    print('Parse error - raw length: ' + str(len(sys.stdin.read())))
" 2>&1)

  echo "$(date '+%Y-%m-%d %H:%M:%S') Batch $BATCH result: $OK" | tee -a "$LOG"

  # Brief pause between batches
  if [ $BATCH -lt 6 ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') Pausing 10s before next batch..." | tee -a "$LOG"
    sleep 10
  fi
done

echo "" | tee -a "$LOG"
echo "$(date '+%Y-%m-%d %H:%M:%S') === All batches (2-6) complete ===" | tee -a "$LOG"

# Final data coverage check
echo "" | tee -a "$LOG"
echo "$(date '+%Y-%m-%d %H:%M:%S') --- Final coverage ---" | tee -a "$LOG"
sqlite3 /Users/xutailang/Projects/quest-datalens/data/datalens.sqlite "
SELECT p.name, p.product_type,
  (SELECT MIN(snapshot_date) FROM panel_engagement WHERE product_id=p.id) as earliest,
  (SELECT MAX(snapshot_date) FROM panel_engagement WHERE product_id=p.id) as latest,
  (SELECT COUNT(*) FROM panel_engagement WHERE product_id=p.id) as eng_weeks,
  (SELECT COUNT(*) FROM panel_revenue WHERE product_id=p.id) as rev_weeks,
  (SELECT COUNT(*) FROM panel_addon_content WHERE product_id=p.id) as addon_weeks
FROM products p WHERE p.name LIKE '%ungeon%'
" 2>&1 | tee -a "$LOG"
