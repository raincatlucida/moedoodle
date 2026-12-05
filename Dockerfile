FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY assets ./assets
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
LABEL org.moedoodle.update-gate="1"
ENV NODE_ENV=production \
    MOEW_RELEASE_PLATFORM=docker \
    HOST=0.0.0.0 \
    PORT=8080 \
    DB_PATH=/app/data/moewdoodle-web.sqlite

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/restore-backup.mjs scripts/update-db.mjs /app/ops/
RUN install -d -o node -g node /app/data
USER node

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz', { signal: AbortSignal.timeout(2500) }).then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "dist/host/main.js"]
