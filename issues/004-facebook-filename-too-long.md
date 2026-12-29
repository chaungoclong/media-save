# 004 — Tải video Facebook lỗi `[Errno 36] File name too long`

- **Nhóm:** Backend / OS (Linux 255-byte filename limit)
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `src/ytdlp.mjs`, `src/queue.mjs`

## Triệu chứng
Tải video từ link chia sẻ Facebook (`https://www.facebook.com/share/v/1AKAh4GKRC/`) thất bại với thông báo chung:
> *Không thể tải video từ link này. Vui lòng kiểm tra lại đường dẫn hoặc thử lại.*

Log thực tế từ `data/state.json`:
```text
ERROR: unable to open for writing: [Errno 36] File name too long: '/home/long/Dev/file-downloader/downloads/29K views · 1.5K reactions ｜ Cristiano Ronaldo： “LÀM ƠN hãy chấm dứt chiến tranh... [1794652874938664].f1967031104269789v.mp4.part'
```

## Nguyên nhân gốc rễ
- Trên Facebook (và TikTok/Instagram), `yt-dlp` thường lấy **toàn bộ nội dung caption** làm `title`.
- Ký tự tiếng Việt có dấu tốn **3 byte/ký tự** và emoji tốn **4 byte/ký tự** theo UTF-8.
- Template cũ `%(title)s [%(id)s].%(ext)s` cộng thêm hậu tố `.f1967031104269789v.mp4.part` vượt quá giới hạn **255 byte** tên file của Linux filesystem (ext4), gây `Errno 36` (`ENAMETOOLONG`).

## Cách khắc phục
1. Đổi `DEFAULT_FILENAME_TEMPLATE` sang cắt theo **byte UTF-8**:
   ```js
   export const DEFAULT_FILENAME_TEMPLATE = '%(title).120B [%(id)s].%(ext)s';
   ```
2. Thêm `--trim-filenames 80` trong `buildDownloadArgs()` làm lớp bảo vệ kép cho mọi nền tảng.
3. Cập nhật `sanitizeFilenameBase()` trong `src/queue.mjs` cắt an toàn theo độ dài **byte UTF-8 <= 120 byte** (không cắt giữa ký tự đa byte) cho luồng tải phụ đề trực tiếp.
4. Bổ sung nhận diện lỗi `file name too long` / `errno 36` trong `formatFriendlyError()`.

## Bài học / Phòng tránh
Khi đặt tên file trên Linux từ dữ liệu người dùng đa ngôn ngữ/emoji, luôn giới hạn theo **byte UTF-8**, không chỉ theo số ký tự `.slice()`.
