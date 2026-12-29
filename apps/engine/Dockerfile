FROM node:22-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/logger/package.json packages/logger/tsconfig.json ./packages/logger/
COPY apps/engine/package.json apps/engine/tsconfig.json ./apps/engine/
RUN pnpm install --filter @mediasave/engine... --frozen-lockfile

COPY packages/logger/src/ ./packages/logger/src/
COPY apps/engine/src/ ./apps/engine/src/
COPY apps/engine/scripts/ ./apps/engine/scripts/
RUN pnpm --filter @mediasave/engine... build

FROM node:22-slim

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

WORKDIR /app

# Download latest standalone yt-dlp binary for container architecture
RUN ARCH="$(dpkg --print-architecture)" \
  && if [ "$ARCH" = "arm64" ]; then ASSET="yt-dlp_linux_aarch64"; else ASSET="yt-dlp_linux"; fi \
  && mkdir -p /app/bin \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ASSET}" -o /app/bin/yt-dlp \
  && chmod 0755 /app/bin/yt-dlp

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/logger/package.json ./packages/logger/
COPY apps/engine/package.json ./apps/engine/
RUN pnpm install --filter @mediasave/engine... --prod --frozen-lockfile --ignore-scripts

COPY --from=builder /app/packages/logger/dist ./packages/logger/dist
COPY --from=builder /app/apps/engine/dist ./apps/engine/dist

RUN mkdir -p /app/downloads /app/data

ENV NODE_ENV=production
ENV PORT=3456

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD sh -c 'curl -fsS "http://127.0.0.1:${PORT:-3456}/api/health" || exit 1'

CMD ["node", "apps/engine/dist/src/server.js"]
