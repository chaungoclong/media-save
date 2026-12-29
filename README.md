# MediaSave — Tải Video & Nhạc

Công cụ web tối giản, hướng tới người dùng cuối để tải **video (MP4)**, **âm thanh (MP3 / M4A)** và **phụ đề (SRT)** từ YouTube, Facebook, TikTok, Instagram, X, Vimeo và hơn 1000 nền tảng khác.

## Cấu trúc Monorepo (`pnpm workspaces`)

Dự án gồm **2 app độc lập** và **1 package dùng chung** (`@mediasave/logger`):

```text
.
├── packages/
│   └── logger/          # @mediasave/logger — Structured logger dùng chung (Node.js & Workers)
│       ├── package.json
│       ├── src/index.ts
│       └── test/logger.test.ts
├── apps/
│   ├── web/             # @mediasave/web — Frontend (public/) + Edge Proxy (Cloudflare Workers)
│   │   ├── Dockerfile   # Chỉ dùng để chạy thử FE/Worker trong Docker local
│   │   ├── package.json
│   │   ├── public/      # app.js, index.html, styles.css
│   │   ├── src/index.ts # Edge Proxy /api/* + KV cache + Static Assets
│   │   ├── test/web.test.ts
│   │   └── wrangler.toml
│   └── engine/          # @mediasave/engine — Backend API (Node.js + Hono + yt-dlp + ffmpeg)
│       ├── Dockerfile
│       ├── package.json
│       ├── scripts/
│       ├── src/
│       └── test/
├── docker-compose.yml
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

- **`apps/web` (FE)**: Phục vụ giao diện tĩnh (`public/`) từ Cloudflare CDN (`[assets]`), cache metadata `/api/inspect` bằng KV, gắn `Bearer token` rồi proxy `/api/*` sang BE.
- **`apps/engine` (BE)**: Thuần Backend API — xử lý `yt-dlp`, `ffmpeg`, hàng đợi tải ngầm, SSE tiến độ và tự dọn ổ đĩa. Không chứa code FE.

## Chạy Local bằng Docker Compose

Chạy cả **FE (`web`) + BE (`engine`)**:

```bash
docker compose up -d --build
```

- FE (giao diện người dùng): **http://localhost:8787**
- BE (API Media Engine): **http://localhost:3456** (`/api/health`)

Chỉ chạy riêng BE:

```bash
docker compose up -d --build engine
```

Tùy biến cấu hình (`ENGINE_PORT`, `WEB_PORT`, `MEDIA_ENGINE_TOKEN`, `PROXY_URL`, `COOKIES_FILE`, TTL dọn file...): sao chép [.env.example](.env.example) thành `.env` rồi chỉnh theo nhu cầu.

## Chạy Local (không Docker)

Yêu cầu: **Node.js >= 22** và **pnpm** (`corepack enable`).

```bash
pnpm install
pnpm setup       # tải yt-dlp về bin/yt-dlp
pnpm dev:engine  # chạy BE tại http://localhost:3456
pnpm dev:web     # chạy FE + Cloudflare Worker local tại http://localhost:8787
```

## Deploy Production

### 1. Deploy Backend (`apps/engine`) lên Render / Railway / VPS

- Kết nối repo với cấu hình Docker:
  - **Dockerfile Path**: `apps/engine/Dockerfile`
  - **Docker Context**: `.` *(thư mục gốc repo)*
- Render/Railway tự inject biến `PORT` (container và `HEALTHCHECK` tự động đọc `${PORT:-3456}`).
- Cấu hình biến môi trường: đặt `MEDIA_ENGINE_TOKEN` (khớp với FE) và tùy chọn `COOKIES_FILE` / `PROXY_URL` theo [.env.example](.env.example).

### 2. Deploy Frontend (`apps/web`) lên Cloudflare Workers

Deploy **trực tiếp từ source**, **không dùng Docker**:

1. Điền `MEDIA_ENGINE_URL` trong [apps/web/wrangler.toml](apps/web/wrangler.toml) (trỏ về HTTPS của BE).
2. Đặt token khớp với BE:
   ```bash
   pnpm --filter @mediasave/web exec wrangler secret put MEDIA_ENGINE_TOKEN
   ```
3. Deploy:
   ```bash
   pnpm deploy:web
   ```
   *(Hoặc kết nối Cloudflare Git Integration với root directory là `apps/web`.)*

## Logging & Debug

Cả `@mediasave/engine` và `@mediasave/web` đều dùng chung package [`@mediasave/logger`](packages/logger/) (không phụ thuộc thư viện ngoài, tương thích cả Node.js và Cloudflare Workers):

- **`LOG_LEVEL`**: `debug` | `info` *(mặc định)* | `warn` | `error` | `silent`
- **`LOG_FORMAT`**:
  - `engine`: mặc định `pretty` khi dev (có màu khi chạy TTY) và `json` (NDJSON) khi `NODE_ENV=production`.
  - `web`: mặc định `json` (tương thích Cloudflare Workers Logs), có thể đặt `pretty` khi chạy local.
- **Truy vết request & job**:
  - Mỗi request đi qua `web` → `engine` đều mang header `X-Request-Id` (đồng thời trả về trên response header) để dễ đối chiếu log giữa gateway và engine.
  - Các log tải media đều gắn `jobId`; đặt `LOG_LEVEL=debug` để xem câu lệnh `yt-dlp` (đã ẩn thông tin nhạy cảm) và chi tiết stderr/đường dẫn file.
- **Bảo mật**: tự động che `token`, `password`, `secret`, `authorization`, `cookie`, thông tin đăng nhập trong `--proxy` URL và query params nhạy cảm.

## Kiểm tra chất lượng code

```bash
pnpm check          # typecheck + lint + format:check + test (cả 2 app)
pnpm build:engine   # build riêng @mediasave/engine
pnpm test:coverage  # build + chạy test kèm báo cáo coverage
```

## Tài liệu lỗi đã gặp

Xem tổng hợp nguyên nhân & cách khắc phục trong [issues/](issues/README.md).
