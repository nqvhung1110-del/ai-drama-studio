import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../store.js';
import { enqueueRaw } from './bridge.js';
import { animateShotWithWorker } from './lipsync.js';
import {
  generateCharacterCard,
  generateShotImage,
  renderClipFromImage,
  normalizeVideoClip
} from '../media/ffmpeg.js';

async function downloadFile(url, outputPath) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Không tải được file media từ URL (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(outputPath, buf);
  return outputPath;
}

function normalizeBase64(str) {
  const cleaned = String(str || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = cleaned.length % 4;
  return pad ? cleaned + '='.repeat(4 - pad) : cleaned;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadRefImages(projectDir, refPaths = []) {
  const out = [];
  for (const rel of refPaths) {
    if (!rel) continue;
    const fp = path.join(projectDir, rel);
    if (!fs.existsSync(fp)) continue;
    try {
      const ext = path.extname(fp).toLowerCase();
      const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      const buf = fs.readFileSync(fp);
      // Giữ kích thước tham chiếu hợp lý (< 3.5MB mỗi ảnh)
      if (buf.length > 0 && buf.length <= 3.5 * 1024 * 1024) {
        out.push({ mimeType, dataBase64: buf.toString('base64') });
      }
    } catch { /* ignore unreadable ref */ }
  }
  return out.slice(0, 2);
}

async function aiStudioGenerateImage({ prompt, outputPath, settings, refImages = [] }) {
  const hasRef = refImages.length > 0;
  const consistencyNote = hasRef
    ? ' Keep the EXACT same character face, hairstyle, age, and outfit from the attached reference portrait.'
    : '';
  const full = `Generate a high quality vertical 9:16 image (not text).${consistencyNote} ${prompt}. Style: ${settings.imageStyle || ''}`;

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await enqueueRaw({
        kind: 'image',
        userText: full,
        refImages: hasRef ? refImages : undefined,
        model: settings.aistudioImageModel || 'gemini-nano-banana-3'
      }, 180000);
      const b64 = r.images?.[0];
      if (!b64) {
        throw new Error(`AI Studio không trả về ảnh (model ${settings.aistudioImageModel}). Debug: ${r.debug || r.text?.slice(0, 180) || 'trống'}`);
      }
      fs.writeFileSync(outputPath, Buffer.from(normalizeBase64(b64), 'base64'));
      return outputPath;
    } catch (err) {
      lastErr = err;
      const msg = String(err.message || '');
      console.warn(`[media] Tạo ảnh lần ${attempt}/3 lỗi:`, msg);
      const isFatal = /HTTP 400|HTTP 403|Chua lay duoc WAA|chưa kết nối|tạm dừng|Da ngat/i.test(msg);
      if (isFatal) throw err;
      if (attempt < 3) {
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastErr;
}

async function generateImage(args) {
  return args.settings.imageProvider === 'aistudio' ? aiStudioGenerateImage(args) : falGenerateImage(args);
}

async function falGenerateImage({ prompt, outputPath, settings }) {
  if (!settings.falApiKey) {
    throw new Error('Chưa nhập fal.ai API key trong mục Cài đặt.');
  }
  const model = settings.falImageModel || 'fal-ai/flux/schnell';
  const res = await fetch(`https://fal.run/${model}`, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: {
      Authorization: `Key ${settings.falApiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      prompt,
      image_size: 'portrait_16_9',
      num_images: 1
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`fal.ai tạo ảnh lỗi: ${data?.detail || data?.message || res.status}`);
  }
  const imgUrl = data?.images?.[0]?.url || data?.image?.url;
  if (!imgUrl) {
    throw new Error('fal.ai không trả về URL ảnh.');
  }
  return downloadFile(imgUrl, outputPath);
}

async function falGenerateVideo({ prompt, imagePath, durationSec, outputPath, settings }) {
  if (!settings.falApiKey) {
    throw new Error('Chưa nhập fal.ai API key trong mục Cài đặt.');
  }
  const model = settings.falVideoModel || 'fal-ai/kling-video/v2.1/standard/image-to-video';
  const imgBuf = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).toLowerCase() === '.jpg' ? 'jpeg' : 'png';
  const dataUri = `data:image/${ext};base64,${imgBuf.toString('base64')}`;

  const submitRes = await fetch(`https://queue.fal.run/${model}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: `Key ${settings.falApiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      prompt,
      image_url: dataUri,
      duration: durationSec > 5 ? '10' : '5',
      aspect_ratio: '9:16'
    })
  });
  const job = await submitRes.json().catch(() => ({}));
  if (!submitRes.ok || !job?.status_url || !job?.response_url) {
    throw new Error(`fal.ai gửi tác vụ video lỗi: ${job?.detail || job?.message || submitRes.status}`);
  }

  const startedAt = Date.now();
  const maxWaitMs = 5 * 60 * 1000;
  while (Date.now() - startedAt < maxWaitMs) {
    await sleep(4000);
    const stRes = await fetch(job.status_url, {
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Key ${settings.falApiKey}` }
    });
    const st = await stRes.json().catch(() => ({}));
    if (st.status === 'COMPLETED') {
      const outRes = await fetch(job.response_url, {
        signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Key ${settings.falApiKey}` }
      });
      const outData = await outRes.json().catch(() => ({}));
      const videoUrl = outData?.video?.url || outData?.data?.video?.url;
      if (!videoUrl) throw new Error('fal.ai không trả về URL video.');
      return downloadFile(videoUrl, outputPath);
    }
    if (st.status === 'FAILED') {
      throw new Error(`fal.ai render video thất bại: ${st?.error || 'Lỗi không xác định'}`);
    }
  }
  throw new Error('Hết thời gian chờ fal.ai render video (quá 5 phút).');
}

export async function generateCharacterPortrait({ character, projectDir, mode, settings }) {
  const filename = `char_${character.id}.png`;
  const outputPath = path.join(projectDir, filename);

  if (mode === 'api') {
    if (settings.imageProvider === 'fal' && !settings.falApiKey) {
      throw new Error('Chưa nhập fal.ai API key. Hãy nhập key hoặc đổi "Nguồn tạo ảnh" sang "AI Studio qua Tampermonkey" trong mục Cài đặt.');
    }
    const prompt = `Portrait of ${character.appearance}, sharp face focus, vertical framing, no text`;
    await generateImage({ prompt, outputPath, settings });
    return filename;
  }

  await generateCharacterCard({ character, projectDir, filename });
  return filename;
}

export async function generateShotMedia({
  shot,
  shotIndex,
  totalShots,
  style = 'drama',
  styleLabel,
  projectDir,
  mode,
  settings,
  referencePaths = [],
  deferWorkerMotion = false
}) {
  const takeTag = `t${shot.takeNumber || 1}`;
  const imgName = `shot_${shotIndex}_${takeTag}.png`;
  const rawVideoName = `shot_${shotIndex}_${takeTag}_raw.mp4`;
  const clipName = `clip_${shotIndex}_${takeTag}.mp4`;
  const imgPath = path.join(projectDir, imgName);
  const rawVideoPath = path.join(projectDir, rawVideoName);
  const clipPath = path.join(projectDir, clipName);

  if (mode === 'comfyui') {
    const baseUrl = (settings.comfyuiUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '');
    const workflowPath = path.join(DATA_DIR, 'comfyui_workflow.json');
    if (!fs.existsSync(workflowPath)) {
      throw new Error(
        `Chưa có file workflow ComfyUI tại ${workflowPath}. Hãy xuất workflow dạng API JSON từ ComfyUI và lưu vào đường dẫn đó (dùng biến {{PROMPT}} trong node prompt).`
      );
    }
    // Check ComfyUI server reachability
    try {
      const ping = await fetch(`${baseUrl}/system_stats`);
      if (!ping.ok) throw new Error(`HTTP ${ping.status}`);
    } catch (err) {
      throw new Error(`Không kết nối được ComfyUI tại ${baseUrl} (${err.message}).`);
    }
    throw new Error(
      `Đã kết nối được ComfyUI tại ${baseUrl}, nhưng bước map node output riêng theo từng workflow tùy chỉnh cần bạn cấu hình thêm node ID trả video/ảnh.`
    );
  }

  if (mode === 'api') {
    const charLook = (shot.characterLooks || []).join('; ');
    const imgPrompt = charLook ? `${shot.visualPrompt}. Characters: ${charLook}` : shot.visualPrompt;
    // Không gửi inline refImages qua AI Studio RPC vì Google trả HTTP 403 ("caller does not have permission")
    // khi đính kèm ảnh base64 vào wire format này. Giữ đồng nhất bằng appearance anchor + stylePreset.
    const refImages = [];
    await generateImage({ prompt: imgPrompt, outputPath: imgPath, settings, refImages });
    let motionApplied = false;
    let motionModeUsed = null;
    let motionError = null;
    if (settings.imageProvider === 'aistudio') {
      const shouldCallWorker = Boolean(
        !deferWorkerMotion &&
        settings.motionServerUrl &&
        String(settings.motionServerUrl).trim() &&
        !settings.reviewBeforeMotion
      );
      if (deferWorkerMotion) {
        return { imagePath: imgName, clipPath: clipName, rawVideoName, motionApplied: false, motionModeUsed: null, motionError: null, deferred: true };
      }
      if (shouldCallWorker) {
        try {
          const voiceFullPath = shot.voicePath ? path.join(projectDir, shot.voicePath) : null;
          const animRes = await animateShotWithWorker({
            serverUrl: settings.motionServerUrl,
            motionMode: settings.motionMode || 'auto',
            motionQuality: settings.motionQuality || 'balanced',
            style,
            shot,
            imagePath: imgPath,
            voicePath: voiceFullPath,
            outputPath: rawVideoPath
          });
          await normalizeVideoClip({
            inputName: rawVideoName,
            outputName: clipName,
            projectDir,
            durationSec: shot.durationSec,
            impactFlash: style === 'action' || shot.sfx === 'hit'
          });
          motionApplied = true;
          motionModeUsed = animRes?.modeUsed || 'both';
        } catch (err) {
          motionError = err.message || 'Lỗi không xác định từ Motion Worker.';
          console.warn(`[media] Motion/LipSync Worker lỗi ở cảnh ${shotIndex + 1}, chuyển sang Ken Burns:`, motionError);
        }
      }
      if (!motionApplied) {
        await renderClipFromImage({
          imageName: imgName,
          outputName: clipName,
          projectDir,
          durationSec: shot.durationSec,
          motionEffect: shot.motionEffect
        });
      }
    } else {
      try {
        await falGenerateVideo({
          prompt: `${shot.visualPrompt}. Subtle realistic cinema motion, ${shot.cameraType}.`,
          imagePath: imgPath,
          durationSec: shot.durationSec,
          outputPath: rawVideoPath,
          settings
        });
        await normalizeVideoClip({
          inputName: rawVideoName,
          outputName: clipName,
          projectDir,
          durationSec: shot.durationSec
        });
        motionApplied = true;
        motionModeUsed = 'fal-i2v';
      } catch (err) {
        motionError = err.message || 'Lỗi fal.ai video.';
        console.warn(`[media] fal.ai video lỗi ở cảnh ${shotIndex + 1}, chuyển sang Ken Burns:`, motionError);
        await renderClipFromImage({
          imageName: imgName,
          outputName: clipName,
          projectDir,
          durationSec: shot.durationSec,
          motionEffect: shot.motionEffect
        });
      }
    }
    return { imagePath: imgName, clipPath: clipName, motionApplied, motionModeUsed, motionError };
  }

  // Mock / Demo mode (100% local FFmpeg, $0)
  await generateShotImage({
    shot,
    shotIndex,
    totalShots,
    styleLabel,
    projectDir,
    filename: imgName
  });
  await renderClipFromImage({
    imageName: imgName,
    outputName: clipName,
    projectDir,
    durationSec: shot.durationSec,
    motionEffect: shot.motionEffect
  });
  return { imagePath: imgName, clipPath: clipName };
}

export async function checkComfyuiHealth(url) {
  const baseUrl = (url || 'http://127.0.0.1:8188').replace(/\/+$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${baseUrl}/system_stats`, { signal: controller.signal });
    clearTimeout(timer);
    return { reachable: res.ok, status: res.status };
  } catch (err) {
    return { reachable: false, error: err.message };
  }
}

export { clipExists };
function clipExists(projectDir, relName) {
  return Boolean(relName && fs.existsSync(path.join(projectDir, relName)));
}
