# Tải Video & Nhạc

Công cụ web tối giản, hướng tới người dùng cuối để tải **video (MP4)** và **âm thanh (MP3 / M4A)** từ YouTube, Facebook, TikTok, Instagram, X, Vimeo và hơn 1000 nền tảng khác.

## Trải nghiệm người dùng (3 bước)

1. **Dán link** — có nút **Dán** nhanh từ clipboard và tự động nhận diện thông tin video/playlist.
2. **Chọn định dạng & chất lượng** — thẻ chọn nhanh trực quan (`4K`, `2K`, `Full HD 1080p`, `HD 720p`, `480p`, `360p` hoặc `MP3 320kbps`, `MP3 128kbps`, `M4A gốc`), kèm mục **Tùy chọn thêm** (cắt đoạn thời gian & phụ đề).
3. **Bấm tải & lưu về máy** — tự động lưu về trình duyệt khi xong, kèm nút **Lưu về máy** trực tiếp trên thẻ tác vụ và thông báo lỗi tiếng Việt dễ hiểu.

## Kiến trúc (Sẵn sàng cho Cloudflare Workers)

- **Frontend + Gateway (`worker/index.mjs` + `wrangler.toml`)**: Chạy trên **Cloudflare Workers** (Hono + Static Assets + tùy chọn KV cache `/api/inspect`).
- **Media Engine (`src/server.mjs` + `Dockerfile`)**: Chạy `yt-dlp` & `ffmpeg` trong container Docker (hoặc local). Toàn bộ cấu hình kỹ thuật (cookies, proxy, thư mục lưu, số luồng) được quản lý phía server qua biến môi trường để giao diện người dùng luôn gọn gàng và an toàn.

## Chạy Local

```bash
npm install
npm run setup
npm start
```

Mở **http://localhost:3456**.

## Cấu hình phía server (biến môi trường)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `PORT` | `3456` | Cổng chạy server |
| `DEFAULT_OUTPUT_DIR` | `./downloads` | Thư mục lưu file tạm trên server |
| `MAX_CONCURRENT` | `2` | Số video tải song song (`1–5`) |
| `CONCURRENT_FRAGMENTS` | `2` | Số luồng tải mảnh (`1–16`) |
| `PROXY_URL` | *(trống)* | Proxy (`http://`, `https://`, `socks5://`, `socks5h://`) |
| `COOKIES_FILE` | `./data/cookies.txt` | Tự động dùng nếu file tồn tại |
| `MEDIA_ENGINE_TOKEN` | *(trống)* | Bearer token bảo vệ `/api/*` khi public |
| `FILE_TTL_MINUTES` | `60` | Tự động xóa file tạm sau số phút này |
| `POST_DOWNLOAD_TTL_MINUTES` | `10` | Rút ngắn thời gian giữ file sau khi người dùng đã lưu về máy |
| `MAX_STORAGE_MB` | `2048` | Giới hạn dung lượng thư mục `downloads/` (LRU xóa file cũ nhất trước) |
| `CLEANUP_INTERVAL_SECONDS` | `300` | Chu kỳ quét dọn tự động (kể cả file mồ côi & `.part`) |

## Deploy Production

- **Media Engine (VPS):** `docker compose up -d --build`
- **Cloudflare Workers Gateway:** điền `MEDIA_ENGINE_URL` trong [wrangler.toml](wrangler.toml), đặt `npx wrangler secret put MEDIA_ENGINE_TOKEN`, rồi chạy `npx wrangler deploy`.

## Kiểm thử

```bash
npm test
```
