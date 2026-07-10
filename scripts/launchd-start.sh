#!/bin/zsh
set -euo pipefail

PROJECT_ROOT="/Users/tayler/Documents/Codex/2026-06-05/xutailang1984-quest-datalens-https-github-com/project/yiruidong-quest-datalens"
PORT="${PORT:-4003}"
HEALTH_URL="http://127.0.0.1:${PORT}/health"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export NODE_ENV="production"
export PORT
export TS_NODE_PROJECT="tsconfig.prod.json"

cd "$PROJECT_ROOT"
mkdir -p data/logs

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> data/logs/launchd-wrapper.log
}

log "launchd wrapper starting for port ${PORT}"

if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
  log "healthy server already listening on ${HEALTH_URL}; waiting instead of starting a duplicate"
  while curl -fsS "$HEALTH_URL" >/dev/null 2>&1; do
    sleep 60
  done
  log "existing server stopped responding; taking over"
fi

log "building production bundle"
npm run build

log "running migrations"
TS_NODE_PROJECT=tsconfig.json npm run migrate

log "starting production server"
exec npm start
