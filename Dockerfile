FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Download latest standalone yt-dlp binary for container architecture
RUN ARCH="$(dpkg --print-architecture)" \
  && if [ "$ARCH" = "arm64" ]; then ASSET="yt-dlp_linux_aarch64"; else ASSET="yt-dlp_linux"; fi \
  && mkdir -p /app/bin \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ASSET}" -o /app/bin/yt-dlp \
  && chmod 0755 /app/bin/yt-dlp

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY scripts/ ./scripts/
COPY src/ ./src/
COPY public/ ./public/

RUN mkdir -p /app/downloads /app/data

ENV NODE_ENV=production
ENV PORT=3456

EXPOSE 3456

CMD ["node", "src/server.mjs"]
