FROM node:22-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

COPY src/ ./src/
COPY scripts/ ./scripts/
COPY worker/ ./worker/
COPY test/ ./test/
RUN pnpm build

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

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY --from=builder /app/dist ./dist
COPY public/ ./public/

RUN mkdir -p /app/downloads /app/data

ENV NODE_ENV=production
ENV PORT=3456

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3456/api/health || exit 1

CMD ["node", "dist/src/server.js"]
