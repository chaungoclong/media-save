# 006 — Lộ lịch sử/trạng thái hệ thống giữa các người dùng & tồn đọng file tạm

- **Nhóm:** UX / Bảo mật / Vận hành
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `src/queue.mjs`, `src/server.mjs`, `public/index.html`, `public/styles.css`, `public/app.js`, `docker-compose.yml`

## Vấn đề
1. **Rò rỉ lịch sử giữa người dùng:** Khi reload hoặc người khác mở trang, danh sách video đã xử lý trước đó vẫn hiển thị.
2. **Lộ trạng thái nội bộ của hệ thống:** Giao diện và API từng để lộ badge kỹ thuật (`yt-dlp`, `ffmpeg`), trạng thái cache (`⚡ Có sẵn`, `fromCache`, `ready`), đường dẫn file trên server (`filepath`), và thông tin vận hành (`Tự động dọn sau 60 phút`, `fileTtlMinutes`).
3. **File tạm tích tụ đầy ổ đĩa:** Không thể trông chờ người dùng tự bấm nút “Dọn mục đã xong”.
4. **Cấu hình quản trị lộ ra frontend:** Các mục `outputDir`, `filenameTemplate`, `proxyUrl`, `cookies.txt` từng cho phép thao tác trực tiếp trên UI end-user và qua API công khai (`PUT /api/settings`, `POST/DELETE /api/settings/cookies`).

## Cách khắc phục
1. **Cô lập phiên (Per-Session Isolation):**
   - Mỗi lần mở/reload trang tự tạo `SESSION_ID` mới trong bộ nhớ (không lưu `localStorage`).
   - `GET /api/queue?sessionId=...` và SSE `/api/events?sessionId=...` chỉ trả tác vụ của đúng phiên đó; bỏ luôn khu vực “Tệp của bạn” trên UI để dùng gọn qua `<dialog>` tiến trình.
2. **Cache file ngầm & ẩn toàn bộ trạng thái nội bộ:**
   - Vẫn tái sử dụng file đã xử lý qua `buildCacheKey()` để tải tức thì, nhưng xóa bỏ `ready`, `readyAudioKeys`, `fromCache`, `fileTtlMinutes`, `⚡ Có sẵn` và ghi chú tự dọn khỏi UI & API.
   - Gỡ các endpoint quản trị công khai (`PUT /api/settings`, `POST/DELETE /api/settings/cookies`); chuyển toàn bộ cấu hình sang biến môi trường phía server.
   - Ép dùng `outputDir` và `filenameTemplate` của server trong `enqueue()` (bỏ qua giá trị do client gửi).
3. **Cơ chế tự động dọn file (`runCleanup` trong `src/queue.mjs`):**
   - **TTL 2 mức:** file chưa tải giữ `FILE_TTL_MINUTES` (60 phút); file đã tải về máy giữ `POST_DOWNLOAD_TTL_MINUTES` (10 phút).
   - **Giới hạn lịch sử:** `MAX_HISTORY_JOBS` (30).
   - **Quota dung lượng LRU:** `MAX_STORAGE_MB` (2048 MB), ưu tiên xóa file đã được tải về trước.
   - **Quét rác mồ côi & `.part`:** tự xóa file tải dở/mồ côi quá hạn.
   - **An toàn đường dẫn & tham chiếu:** chỉ xóa file bên trong `downloads/` (`isPathInsideDir`) và kiểm tra không còn job nào khác đang dùng chung file trước khi `unlink`.
