# ── Stage 1: Build ──────────────────────────────
FROM node:20-slim AS builder

WORKDIR /app

# Install deps first (cache layer)
COPY package.json package-lock.json* yarn.lock* ./
RUN npm install

# Copy source and build
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Prune devDependencies but keep tsconfig-paths (needed at runtime)
RUN npm prune --production

# ── Stage 2: Runtime ───────────────────────────
FROM node:20-slim AS runtime

WORKDIR /app

# Copy production node_modules
COPY --from=builder /app/node_modules ./node_modules

# Copy compiled output
COPY --from=builder /app/dist ./dist

# Copy tsconfig for path aliases (production version maps @xxx/* → dist/*)
COPY --from=builder /app/tsconfig.json ./tsconfig.build.json
COPY tsconfig.prod.json ./tsconfig.json

# Copy package.json (for version info)
COPY package.json ./

# Copy frontend static files
COPY frontend/ ./frontend/

# Copy DB migrations
COPY migrations/ ./migrations/

# Data volume mount point
RUN mkdir -p /app/data/captures /app/data/screenshots
VOLUME ["/app/data"]

# Environment defaults (override via docker-compose or .env)
ENV NODE_ENV=production
ENV PORT=4001
ENV DB_PATH=/app/data/datalens.sqlite
ENV COOKIES_PATH=/app/data/cookies.json
ENV SCREENSHOTS_DIR=/app/data/screenshots
ENV SCRAPER_CAPTURE_DIR=/app/data/captures
ENV SCRAPER_HEADLESS=true

# Bind to all interfaces for LAN access
# (app.listen binds to 0.0.0.0 inside container)

EXPOSE 4001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4001/health', r => { process.exit(r.statusCode===200?0:1) }).on('error', ()=>process.exit(1))"

CMD ["node", "-r", "tsconfig-paths/register", "dist/index.js"]
