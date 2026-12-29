# 005 — Hono ném lỗi `This context has no ExecutionContext` khi chạy test Worker

- **Nhóm:** Cloudflare Worker / Unit Test
- **Trạng thái:** Đã sửa
- **File ảnh hưởng:** `worker/index.mjs`

## Triệu chứng
Test gateway `worker/index.mjs` bằng `app.request(...)` trong Node test runner trả HTTP `500` ở endpoint `POST /api/inspect` khi ghi cache vào mock `INSPECT_CACHE` KV:

```text
Error: This context has no ExecutionContext
    at get executionCtx (node_modules/hono/dist/context.js:97:14)
```

## Nguyên nhân gốc rễ
Trong Hono, `c.executionCtx` là một getter ném ngoại lệ nếu ứng dụng chạy ngoài runtime Cloudflare Workers (ví dụ khi gọi `app.request()` trong `node --test` mà không truyền `ExecutionContext`).

## Cách khắc phục
Bọc việc truy cập `c.executionCtx` trong `try/catch`, fallback sang `await cacheWrite` khi không có `ExecutionContext`:

```js
let ctx = null;
try {
  ctx = c.executionCtx;
} catch {
  ctx = null;
}
if (ctx?.waitUntil) {
  ctx.waitUntil(cacheWrite);
} else {
  await cacheWrite;
}
```

## Bài học / Phòng tránh
Trong code Hono chạy đa môi trường (Cloudflare Workers + Node tests), không dùng optional chaining trực tiếp lên getter `c.executionCtx?.waitUntil` vì chính getter sẽ throw trước khi `?.` kịp kiểm tra.
