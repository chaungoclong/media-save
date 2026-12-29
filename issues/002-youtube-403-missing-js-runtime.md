# 002 — YouTube thường xuyên báo `HTTP Error 403: Forbidden`

- **Nhóm:** Backend / `yt-dlp`
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `src/ytdlp.mjs`, `src/queue.mjs`, `docker-compose.yml`, `README.md`

## Triệu chứng
Khi tải video/audio từ YouTube, giao diện liên tục hiển thị thông báo:
> *Nền tảng đang tạm giới hạn truy cập. Vui lòng thử lại sau ít phút.*

Log thực tế từ `data/state.json`:
```text
WARNING: [youtube] No supported JavaScript runtime could be found. Only deno is enabled by default; to use another runtime add --js-runtimes RUNTIME[:PATH] to your command/config.
ERROR: unable to download video data: HTTP Error 403: Forbidden
```

## Nguyên nhân gốc rễ
1. Từ `yt-dlp` bản mới (2026.12.12), YouTube yêu cầu giải mã JS challenge (EJS) và `yt-dlp` chỉ bật mặc định `deno`. Môi trường hiện tại không cài `deno` nên một số format bị thiếu hoặc bị trả `403`.
2. Giá trị `--concurrent-fragments` mặc định cao (`4`) cùng thiếu giãn cách request (`--sleep-requests`) dễ khiến YouTube bóp tốc độ hoặc trả `403`/`429` chập chờn.
3. Cache JS player cũ trong một số phiên có thể gây `403` lặp lại.

## Cách khắc phục
1. **Bật Node.js làm JS runtime** (tận dụng sẵn Node v22 đang chạy server):
   - Truyền `--js-runtimes node:${process.execPath}` cho cả `inspectUrl()` và `buildDownloadArgs()`.
2. **Giãn cách request & tăng retry mặc định**:
   - Hạ mặc định `--concurrent-fragments` từ `4` xuống `2`.
   - Thêm `--sleep-requests 0.5`, `--retries 5`, `--fragment-retries 5`, `--extractor-retries 3`, `--retry-sleep http:exp=1:10`, `--retry-sleep fragment:exp=1:10`.
3. **Chuỗi fallback 2 tầng tự động cho Video/Audio YouTube**:
   - Tầng 1 (chờ `1.5s` với `403`, `3s` với `429`): `--concurrent-fragments 1 --force-ipv4 --rm-cache-dir --sleep-requests 1 --extractor-args youtube:player_client=web_safari,tv_simply`.
   - Tầng 2 (nếu vẫn lỗi): `--sleep-requests 1.5 --rm-cache-dir --extractor-args youtube:player_client=mweb,web_embedded,ios`.

## Lưu ý vận hành Production
Khi deploy lên IP datacenter (VPS/Docker), YouTube có thể chặn bot nghiêm ngặt hơn; có thể cấu hình thêm `COOKIES_FILE` hoặc `PROXY_URL` qua biến môi trường.
