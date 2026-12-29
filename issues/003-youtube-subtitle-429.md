# 003 — Tải phụ đề YouTube báo `HTTP Error 429: Too Many Requests`

- **Nhóm:** Backend / `yt-dlp`
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `src/ytdlp.mjs`, `src/queue.mjs`

## Triệu chứng
Chế độ tải video/audio chạy bình thường sau khi bật Node JS runtime, nhưng bấm tải phụ đề (tab **💬 Phụ đề**) báo lỗi giới hạn.

Log thực tế từ `data/state.json`:
```text
[info] Writing video subtitles to: .../video.vi.srt
ERROR: Unable to download video subtitles for 'vi': HTTP Error 429: Too Many Requests
[retry] Retrying with YouTube fallback client (android_vr,tv,web_safari) + IPv4
WARNING: [youtube] android_vr client https formats require a GVS PO Token...
ERROR: Unable to download video subtitles for 'vi': HTTP Error 429: Too Many Requests
```

## Nguyên nhân gốc rễ
1. Khi tải phụ đề, `yt-dlp` gọi lại toàn bộ quy trình lấy webpage/player API của YouTube thêm một lần nữa (dù `/api/inspect` đã lấy xong danh sách và URL phụ đề trước đó).
2. Khi bị `429`, hệ thống retry ngay ở `0ms` và dùng nhầm fallback client của video (`android_vr`), gây thêm request thừa và cảnh báo PO Token.

## Cách khắc phục
1. **Cache URL phụ đề phía server khi `inspect`** (`subtitleUrlCache`, TTL 10 phút, không lộ ra client):
   - Lưu `{ vttUrl, json3Url, title, id }` theo `(url, lang, isAuto)`.
2. **Tải trực tiếp & chuyển sang `.srt` bằng JS thuần**:
   - Thêm `vttToSrt()` và `json3ToSrt()` trong `src/ytdlp.mjs`.
   - Khi tải phụ đề, `fetch()` trực tiếp URL đã cache bằng browser `User-Agent`, chuyển sang `.srt` và ghi thẳng vào `downloads/` — **0 lần gọi thêm YouTube player API**.
3. **Fallback an toàn khi direct fetch thất bại**:
   - Chờ `3s` trước khi retry nếu dính `429` (có hủy timer khi bấm Hủy/Xóa).
   - Fallback phụ đề dùng `--sleep-subtitles 2` (tăng lên `3` ở lần retry) và `--force-ipv4`, không truyền `player_client` video.
   - Tách thông báo lỗi riêng cho phụ đề 429: *"YouTube đang tạm giới hạn tải phụ đề cho video này. Vui lòng thử lại sau ít phút."*
