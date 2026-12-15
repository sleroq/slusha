FROM oven/bun:1.4.5 AS builder
WORKDIR /app
COPY package.json bun.lock ./
COPY web/package.json ./web/package.json
COPY packages/mini-app/package.json ./packages/mini-app/package.json
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:web

FROM oven/bun:1.4.5 AS prod-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY web/package.json ./web/package.json
COPY packages/mini-app/package.json ./packages/mini-app/package.json
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5
WORKDIR /app
ENV NODE_ENV=production BACKUP_DIR=/app/backups
RUN apt-get update && apt-get install -y --no-install-recommends curl ffmpeg postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o bun -g bun /app/backups \
    && install -d -m 0700 -o bun -g bun /app/link-reader
COPY --from=prod-deps --chown=bun:bun /app/node_modules ./node_modules
COPY --from=builder --chown=bun:bun /app/src ./src
COPY --from=builder --chown=bun:bun /app/locales ./locales
COPY --from=builder --chown=bun:bun /app/shared ./shared
COPY --from=builder --chown=bun:bun /app/web/build ./web/build
COPY --from=builder --chown=bun:bun /app/package.json ./package.json
USER bun
CMD ["bun", "src/main.ts"]
