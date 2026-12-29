# 001 — Spinner “Đang lấy thông tin video...” luôn quay khi mới vào trang

- **Nhóm:** UI / CSS
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `public/styles.css`

## Triệu chứng
Ngay khi vừa mở hoặc tải lại trang, thanh spinner **“Đang lấy thông tin video...”** (và một số khối có thuộc tính `hidden` như thẻ kết quả, modal phụ) vẫn hiển thị và quay liên tục dù chưa nhập link.

## Nguyên nhân gốc rễ
Các rule CSS khai báo trực tiếp `display: flex` hoặc `display: grid` (trên `.status-bar`, `.result-card`, `.preview`, `.sub-lang-wrap`, `.inline-icon-btn`) có độ ưu tiên cao hơn user-agent stylesheet mặc định `[hidden] { display: none; }` của trình duyệt.

## Cách khắc phục
Thêm rule toàn cục ngay sau reset `box-sizing` trong `public/styles.css`:

```css
[hidden] {
  display: none !important;
}
```

## Bài học / Phòng tránh
Khi sử dụng thuộc tính HTML `hidden` để ẩn/hiện phần tử kết hợp với CSS `flex`/`grid`, luôn khai báo `[hidden] { display: none !important; }` ở tầng reset toàn cục.
