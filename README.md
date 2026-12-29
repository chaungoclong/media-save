# MediaSave — Tải Video & Nhạc

Công cụ web tối giản, hướng tới người dùng cuối để tải **video (MP4)**, **âm thanh (MP3 / M4A)** và **phụ đề (SRT)** từ YouTube, Facebook, TikTok, Instagram, X, Vimeo và hơn 1000 nền tảng khác.

## Chạy nhanh bằng Docker (1 lệnh)

Chỉ cần máy có Docker & Docker Compose:

```bash
docker compose up -d --build
```

Sau đó mở trình duyệt tại **http://localhost:3456**. Container đã đóng gói sẵn Node.js 22 (`dist/`), `pnpm`, `ffmpeg`, `yt-dlp` và `HEALTHCHECK`.

- Tùy biến cấu hình (cổng, `MEDIA_ENGINE_TOKEN`, `PROXY_URL`, `COOKIES_FILE`, TTL dọn file...): sao chép [.env.example](.env.example) thành `.env` rồi chỉnh theo nhu cầu.

## Chạy Local (không Docker)

Yêu cầu: **Node.js >= 22** và **pnpm** (`corepack enable`).

```bash
pnpm install
pnpm setup
pnpm dev
```

Mở **http://localhost:3456**.

## Kiểm tra chất lượng code

```bash
pnpm check          # typecheck + lint + format:check + test
pnpm test:coverage  # build + chạy test kèm báo cáo coverage
```

## Kiến trúc Hybrid (Cloudflare Workers + Docker Media Engine)

- **Gateway (`worker/index.ts` + `wrangler.toml`)**: Chạy trên **Cloudflare Workers** (Hono + Static Assets + tùy chọn KV cache `/api/inspect`).
- **Media Engine (`src/server.ts` + `Dockerfile`)**: Chạy `yt-dlp` & `ffmpeg` trong container Docker.

Deploy Gateway lên Cloudflare Workers:

1. Điền `MEDIA_ENGINE_URL` trong [wrangler.toml](wrangler.toml) (trỏ về HTTPS của Media Engine).
2. Đặt token khớp với server: `pnpm dlx wrangler secret put MEDIA_ENGINE_TOKEN`.
3. Deploy: `pnpm dlx wrangler deploy`.

## Tài liệu lỗi đã gặp

Xem tổng hợp nguyên nhân & cách khắc phục trong [issues/](issues/README.md).
