FROM node:22-slim

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PNPM_HOME/bin:$PATH"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

WORKDIR /app

# Copy workspace manifests trước để Corepack dùng đúng phiên bản pnpm đã ghim
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/logger/package.json ./packages/logger/
COPY apps/web/package.json ./apps/web/
RUN pnpm install --filter @mediasave/web... --prod --frozen-lockfile
RUN pnpm add -g wrangler

COPY packages/logger/src/ ./packages/logger/src/
COPY apps/web/wrangler.toml ./apps/web/
COPY apps/web/src/ ./apps/web/src/
COPY apps/web/public/ ./apps/web/public/

WORKDIR /app/apps/web

EXPOSE 8787

CMD ["sh", "-c", "wrangler dev --ip 0.0.0.0 --port 8787 --var MEDIA_ENGINE_URL:${MEDIA_ENGINE_URL:-http://engine:3456} --var MEDIA_ENGINE_TOKEN:${MEDIA_ENGINE_TOKEN:-} --var LOG_LEVEL:${LOG_LEVEL:-info} --var LOG_FORMAT:${LOG_FORMAT:-pretty}"]
