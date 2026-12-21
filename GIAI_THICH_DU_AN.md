# TỔNG QUAN & HƯỚNG DẪN TIẾP TỤC DỰ ÁN: AI DRAMA STUDIO + FORGE LOCAL + COLAB WORKER

Tài liệu này tổng hợp toàn bộ kiến trúc, cấu hình, các nâng cấp đã hoàn thành, lỗi đã vá và định hướng tiếp theo của hệ thống **AI Drama Studio** để tiếp tục phát triển trên Gemini Web.

---

## 1. Kiến trúc hệ thống trên máy cục bộ (Windows · RTX 3050 4GB · Node.js · FFmpeg 8.1.1)

| Thành phần | Đường dẫn trên máy | Vai trò & Cổng chạy |
|---|---|---|
| **AI Drama Studio** | `D:\ai-drama-studio` | App chính (Node.js zero-dependency + vanilla HTML/CSS/JS + FFmpeg). Khởi động bằng `Start-Studio.bat` tại `http://localhost:3456`. |
| **SD WebUI Forge Local** | `D:\Forge` | Tạo ảnh nhân vật & khung hình 9:16 cục bộ miễn phí trên RTX 3050 4GB. Khởi động bằng `D:\Forge\Start-Forge-Drama.bat` tại **`http://127.0.0.1:7862`** (tách riêng cổng để không đụng app viết truyện `7860`). |
| **Colab GPU Motion Worker** | `D:\ai-drama-studio\colab\worker.py` | Chạy `Wan2.1-I2V-14B-480P` (tạo chuyển động) + `MuseTalk v1.5` / `Wav2Lip` (nhép miệng) + `Edge-TTS`. Repo GitHub Public: `https://github.com/nqvhung1110-del/ai-drama-studio` (Colab kéo trực tiếp `colab/worker.py` từ nhánh `main`). |
| **Tampermonkey Bridge** | `D:\ai-drama-studio\userscript\` | Nối AI Drama Studio với Google AI Studio không cần API key. Chỉ dùng 3 model hợp lệ: `gemini-4-hydrogen`, `gemini-helium`, `gemini-4-neon`. |
| **App Viết Truyện liên kết** | `C:\Users\USER\Downloads\Github` (`nhập-vai-11.2`) | Đã gắn nút 1-chạm `🎬 Tạo Video` trong `components/GameUI.tsx` gửi chương + Wiki nhân vật về `POST http://localhost:3456/api/import-story-turn`. **(QUY TẮC BẮT BUỘC: không sửa `constants.ts` và `.git` trong thư mục này).** |

---

## 2. Cấu hình Model & Thông số đang dùng trên Forge Local (`D:\Forge`)

Xem danh sách đầy đủ toàn bộ file model, LoRA, ControlNet, ESRGAN, extension trong file `forge-setup/FORGE_MODELS_INVENTORY.txt` đi kèm trong gói zip.

1. **🌟 3D Trung Quốc / Tu tiên / Đô thị 3D (`stylePreset: "donghua"` — MẶC ĐỊNH hiện tại):**
   - **Checkpoint:** `Guofeng4.2XL.safetensors` (`6.46 GB`)
   - **Thông số:** `DPM++ 2M SDE` + `Karras`, `20 steps`, `CFG 6.5`, `CLIP Skip 1`, độ phân giải gốc `768×1216` (chống lỗi xếp chồng 3 đầu của SDXL).
   - **Tăng nét không tốn thêm peak VRAM:** tự bật **`PerturbedAttentionGuidance Integrated`** (`[true, 2.5, 0.0, 0.0, 0.75]`).
   - **ADetailer Slot 1 (mặt):** prompt riêng cho da sứ ánh ngọc 3D (`flawless luminous porcelain skin, subsurface scattering, jewel-like eyes`), chặn lỗ chân lông/ảnh thô.
   - **ADetailer Slot 2 (tay):** `hand_yolov8n.pt` sửa bàn tay 5 ngón.
2. **🎬 Người thật K-Drama (`stylePreset: "kdrama"`):**
   - **Checkpoint:** `RealVisXL_V5.0_fp16.safetensors` (`6.46 GB`) + `<lora:photorealistic_slider_sdxl:0.45>`.
   - **Thông số:** `DPM++ 2M` + `Karras`, `18 steps`, `CFG 4.5`, prompt ảnh chụp 35mm tự nhiên (không dùng tag booru/anime gây bóng nhựa).
3. **✨ Anime 2D (`stylePreset: "anime"`):**
   - **Checkpoint:** `WAI-Nsfw-Illustrious-17.safetensors` (`6.46 GB`), `CLIP Skip 2`, `CFG 6.0`, `18 steps`.
4. **Khóa mặt & Nâng nét chung:**
   - **IP-Adapter Face:** `ip-adapter-plus-face_sdxl_vit-h` + module **`CLIP-ViT-H (IPAdapter)`** (`processor_res: 512`, `hr_option: 'Low res only'` để an toàn 4GB VRAM).
   - **Dual IP-Adapter:** tự chia mask trái/phải mượt (`buildSplitMaskPngBase64`) cho cảnh 2 người.
   - **Hires.Fix `1.25×` (`4x-UltraSharp.pth`):** chỉ kích hoạt trên cảnh cận mặt để tối ưu tốc độ trên RTX 3050 4GB.
   - **Tắt `DMD2` mặc định (`forgeUseDmd2: false`):** ưu tiên chất lượng đẹp thay vì 6 steps nhòe.

---

## 3. Bản đồ file mã nguồn chính trong `ai-drama-studio/`

- **`server.js`**: HTTP API server (port `3456`), CORS cho App viết truyện, upload ảnh mặt mẫu (`POST /api/projects/:id/characters/:charId/avatar`), Kho mặt tùy chọn (`/api/cast-library*`), ghép nhiều tập (`POST /api/projects/merge`), tự chia chương truyện dài (`splitLongChapter` + `POST /api/import-story-turn`), thêm/xóa/di chuyển cảnh, sửa tiếng Việt, dọn rác, tạo tập tiếp theo (`sequel`).
- **`src/store.js`**: Quản lý `projects.json`, `settings.json`, `cast_library.json`, định nghĩa 3 visual profiles (`donghua`, `kdrama`, `anime`) trong `resolveVisualProfile`.
- **`src/pipeline.js`**: Điều phối 3 bước (Kịch bản → Chân dung & Cảnh quay song song Colab Overlap → Dựng FFmpeg), hỗ trợ `Duyệt kịch bản trước`, `▶ Tiếp tục vẽ dở` (kể cả sau khi máy tính reset), và reroll/animate từng cảnh.
- **`src/adapters/llm.js`**: Prompt đạo diễn 9:16 (`buildSystemPrompt`), khóa mỹ học 3D Trung Quốc, quy tắc 180°, chống rối tay chân/cụt thân trên SDXL, cấm tên riêng & cấm diễn lố/chọc ngón tay cho Wan2.1, hỗ trợ `translateShotDirectionVi` (sửa cảnh bằng tiếng Việt).
- **`src/adapters/media.js`**: Gọi Forge API tuần tự hóa VRAM (`enqueueForgeJob`), fallback 3 tầng chống OOM, khóa `solo` 1 nhân vật cho mọi cảnh `Cận cảnh phản ứng` / `Cận cảnh ánh mắt`, bơm biểu cảm mạnh vào cả prompt gốc lẫn `ADetailer` (`denoise 0.38`), bật `PAG` cho `Guofeng4.2XL`, Auto Quality & Face-Check.
- **`src/adapters/lipsync.js`**: Xây prompt chuyển động tinh gọn cho `Wan2.1` (`buildMotionPrompt`), bộ lọc `sanitizeMotionPromptForWan` (chặn nhìn camera, sửa ngược hướng trái/phải, diệt từ gây nhe răng quái vật `sneer/jaw clenching/nostrils flare` và bịa tay `jabs finger`), thêm hiệu ứng tóc bay/dải lụa/hạt sáng riêng cho `donghua`.
- **`src/adapters/tts.js`**: Edge-TTS 10 cảm xúc, cắt khoảng lặng `-38dB`, pre-roll `40ms`, tail `60ms`.
- **`src/media/ffmpeg.js`**: Dựng video `1080×1920 30fps`, ambient soundbed tự động (`-24dB`), khóa đồng bộ lip-sync `0ms` drift (không `setpts` trên clip AI), `mergeEpisodes` nối nhiều tập `final.mp4` + tự dời mốc phụ đề `captions.srt`.
- **`colab/worker.py`**: FastAPI worker cho Colab GPU (`Wan2.1-I2V-14B-480P` + `FirstBlockCache` + `Color Bridge` Lab + `Motion Score Guard < 0.42` + `Face-Upper Preserve` cho Wav2Lip + `haarcascade_profileface.xml` bắt mặt nghiêng 3/4 + khóa 3D Donghua).
- **`public/index.html` & `public/app.js`**: Giao diện 1 chạm chọn **`🌟 3D Trung Quốc` / `🎬 Người thật` / `✨ Anime 2D`**, nhập `_Save.json` tự chia Phần 1/2/3/4, nút `🔗 Ghép tập`, nút `📷 Ảnh` · `📚 Kho mặt` · `💾 Lưu` trên từng nhân vật (opt-in 100%, không tự gán cố định để AI vẫn tự do sáng tạo nhân vật mới).

---

## 4. Trạng thái hiện tại & Lưu ý quan trọng

1. **Git Local vs GitHub:** Thư mục `D:\ai-drama-studio` đã commit đầy đủ tới bản mới nhất (`e8613e2`, đã vá lỗi `speakerIndex is not defined` trong `llm.js`), nhưng **chưa push lên GitHub** vì cần xác thực tài khoản GitHub của người dùng. Trước khi chạy Colab mới, chạy `git push origin main` tại `D:\ai-drama-studio` rồi chạy lại Ô 2 trên Colab để nhận `colab/worker.py` mới.
2. **Hạn mức Colab Pro:** Tài khoản Google AI Pro hiện còn `1.18` Compute Units (chưa đủ mở `A100`), sẽ hồi lại vào ngày gia hạn gói tháng kế tiếp (trong lúc chờ có thể vẽ toàn bộ ảnh 3D miễn phí bằng Forge Local hoặc dùng tạm `T4`/Gmail khác).
3. **Lưu ý vận hành:**
   - Luôn khởi động lại `D:\ai-drama-studio\Start-Studio.bat` sau khi sửa code Node.js.
   - Bật `CUDA - Sysmem Fallback Policy: Prefer No Sysmem Fallback` trong NVIDIA Control Panel giúp RTX 3050 4GB không bị tụt tốc khi gần đầy VRAM.
   - Tuyệt đối giữ đúng nguyên tắc và phải ưu tiên cho phép thoải mái làm nội dung 18+/NSFW, chỉ tối ưu chất lượng hình ảnh điện ảnh/3D Donghua/anime và animation mượt tự nhiên.

---

## 5. Gợi ý các mục phát triển tiếp theo

1. **Chuyển cảnh `fade` mượt giữa các tập khi dùng `🔗 Ghép tập`:** thêm fade đen ngắn `0.25s` giữa các tập nối trong `mergeEpisodes` (`src/media/ffmpeg.js`).
2. **Checkbox bật/tắt `⚡ PAG` trong modal Cài đặt Forge:** cho phép người dùng tắt nhanh PAG khi muốn vẽ nháp nhanh hơn ~20% trên `Guofeng4.2XL`.
3. **Nâng cấp nhận diện mặt trên `colab/worker.py` sang MediaPipe / YuNet** (thay Haar Cascade) để bắt chuẩn 99% mặt nghiêng 3/4 cho Lip-Sync, kết hợp **Pose-Aware Motion Check** khóa dáng tay theo ảnh gốc trong `lipsync.js`.
