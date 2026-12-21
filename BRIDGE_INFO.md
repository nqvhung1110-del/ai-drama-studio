# Tài liệu đối chiếu Bridge (`AI Drama Studio` ↔ `Google AI Studio`)

Tài liệu này giúp đối chiếu nhanh 2 đầu của Bridge mỗi khi chỉnh sửa:

## 1. Vị trí 2 file Bridge chuẩn (Single Source of Truth)
- **Đầu server (Node.js):** `D:\ai-drama-studio\src\adapters\bridge.js`
- **Đầu trình duyệt (Tampermonkey):** `D:\ai-drama-studio\userscript\aistudio-drama-bridge.user.js`

*(Không nhân bản nhiều file `.user.js` ở các chỗ khác để tránh lệch phiên bản.)*

---

## 2. Trạng thái hiện tại
- **Phiên bản userscript:** `v2.6.0` (hiển thị trên bảng: `Drama Bridge v2.6 (3456)` — đồng bộ cơ chế anti-block của Story Bridge & dùng chung `W.__sharedAiStudioBridge` để chạy song song không xung đột)
- **Model viết kịch bản (LLM):** chỉ dùng 3 model:
  1. `gemini-4-hydrogen` (mặc định)
  2. `gemini-helium`
  3. `gemini-4-neon`
- **Model vẽ ảnh:** `gemini-nano-banana-3` (`Nano Banana 3`)
- **Gửi `refImages` qua AI Studio RPC:** **TẮT** trong `src/adapters/media.js` vì Google RPC trả `HTTP 403 ("The caller does not have permission")` khi đính kèm inline image base64. Giữ đồng nhất bằng mô tả ngoại hình (`appearance`) + preset phong cách (`donghua` / `kdrama` / `anime`).

---

## 3. Lịch sử sửa lỗi Bridge (để sau này đối chiếu)
| Phiên bản | Nội dung | File |
| --- | --- | --- |
| `v2.4.0` | Dung hợp từ Bridge v2.6.15: Auto-WAA (`ensureWaaReady`), nút `Giu tab` (WebAudio chống ngủ tab), `Think: Low/Med/High`, `Sau nhu Neon`, KeepAlive ping 15s, tự làm mới WAA khi `401/403`, smart retry `429/503` & bọc ngữ cảnh kịch bản nếu trả rỗng. | `userscript/aistudio-drama-bridge.user.js` |
| `v2.1.0` | Thêm xử lý tạo ảnh (`job.kind === "image"`), bỏ `4-carbon`, chuẩn hóa base64 URL-safe, thêm `/bridge/ping`, nâng limit `/bridge/done` lên `30 MB`. | `userscript`, `server.js`, `src/adapters/bridge.js` |
| `v2.1.1` | Bỏ `thinkingConfig` `[1, null, null, 3]` khi vẽ ảnh để hết lỗi `HTTP 400: Thinking level is not supported`. | `userscript` |
| `v2.1.2` | Thêm chốt `W.__dramaBridgeInstanceActive` chống 2 bản script chạy trùng, ghi rõ thiếu `key/svc/snap`. | `userscript` |
| `v2.2.0` | Hỗ trợ retry ảnh rỗng + backoff khi offline (`pollLoop`). | `userscript`, `src/adapters/media.js` |
| `v2.2.1` | Lưu model, `forceModel`, vị trí panel vào `localStorage` (`drama_bridge_cfg_v2`). | `userscript` |
| `v2.2.2` | Đổi `max_output_tokens` từ `32768` sang `null` cho nhánh tạo ảnh (`Nano Banana 3`). | `userscript` |
| `v2.3.0` | Dùng `genCfg` tối thiểu cho ảnh + chuỗi tự fallback khi `HTTP 400` (`wire` → `wireTextOnly` → `genCfg: []`); mở rộng bắt cả `403` khi có `refImages`; dừng retry vô ích ở `media.js` cho `400/403`. | `userscript`, `src/adapters/media.js` |
| `server` | Cập nhật `lastPollAt = Date.now()` trong `completeJob()` & `failJob()`, nâng ngưỡng `alive` lên `60s` để Chrome throttle tab nền không rớt kết nối giả. | `src/adapters/bridge.js` |

---

## 4. Checklist nhanh khi gặp lỗi
- **Chỉ bật duy nhất 1 script** `AI Studio Drama Bridge` trong Tampermonkey và chỉ mở **1 tab `aistudio.google.com`**.
- **Nhìn tiêu đề bảng** ở góc trái tab AI Studio phải đúng `Drama Bridge v2.4 (3456)`.
- **Mỗi khi sửa file trong `src/` hoặc `server.js`** → tắt & mở lại `Start-Studio.bat`.
- **Mỗi khi sửa `userscript/aistudio-drama-bridge.user.js`** → dán đè vào Tampermonkey → Save → F5 tab AI Studio → gõ `Hi` 1 lần.
