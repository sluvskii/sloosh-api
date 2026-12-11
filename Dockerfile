FROM node:22-alpine

WORKDIR /app

# Install production + tsx runtime dependencies cleanly
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi && npm cache clean --force

# Copy application source
COPY tsconfig.json ./
COPY src ./src

# Prepare image cache mount point owned by non-root `node` user
RUN mkdir -p /data/image-cache && chown -R node:node /app /data/image-cache

USER node

ENV NODE_ENV=production
ENV NODE_OPTIONS="--dns-result-order=ipv4first"
ENV UV_THREADPOOL_SIZE="16"
ENV PORT=3000
ENV HOST=0.0.0.0

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O - http://127.0.0.1:3000/health | grep -q '"status":"ok"' || exit 1

CMD ["node", "--import", "tsx", "src/server.ts"]
