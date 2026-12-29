# Tổng hợp các lỗi & vấn đề đã gặp

Thư mục này ghi lại toàn bộ lỗi kỹ thuật, hạn chế nền tảng và vấn đề UX/bảo mật đã phát sinh trong quá trình xây dựng **MediaSave**, kèm nguyên nhân gốc rễ và cách khắc phục.

| ID | Vấn đề | Nhóm | Trạng thái | File liên quan |
|---|---|---|---|---|
| [001](001-css-hidden-overridden.md) | Spinner “Đang lấy thông tin video...” luôn quay khi mới mở trang | UI / CSS | Đã sửa | `public/styles.css` |
| [002](002-youtube-403-missing-js-runtime.md) | YouTube thường xuyên báo `HTTP Error 403: Forbidden` (lỗi giới hạn) | Backend / `yt-dlp` | Đã sửa | `src/ytdlp.mjs`, `src/queue.mjs` |
| [003](003-youtube-subtitle-429.md) | Tải phụ đề YouTube báo `HTTP Error 429: Too Many Requests` | Backend / `yt-dlp` | Đã sửa | `src/ytdlp.mjs`, `src/queue.mjs` |
| [004](004-facebook-filename-too-long.md) | Tải video Facebook thất bại do `[Errno 36] File name too long` | Backend / OS | Đã sửa | `src/ytdlp.mjs`, `src/queue.mjs` |
| [005](005-hono-execution-ctx-in-tests.md) | Hono ném lỗi `This context has no ExecutionContext` khi chạy test Worker | Worker / Test | Đã sửa | `worker/index.mjs` |
| [006](006-privacy-state-leak-and-disk-cleanup.md) | Lộ lịch sử/trạng thái hệ thống giữa các người dùng & tồn đọng file tạm | UX / Bảo mật / Vận hành | Đã sửa | `src/queue.mjs`, `src/server.mjs`, `public/*` |
