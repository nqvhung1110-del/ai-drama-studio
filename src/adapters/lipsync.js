import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function loadCompressedImageForUpload(imagePath) {
  const origBuf = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const origMime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  // Nếu ảnh PNG lớn (> 350KB), nén sang JPEG Q88 (~150-250KB) bằng FFmpeg để upload qua Cloudflare nhanh gấp 5-8x
  if (origMime !== 'image/jpeg' && origBuf.length > 350 * 1024) {
    const tmpJpg = `${imagePath}.upload_${Date.now()}.jpg`;
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', imagePath, '-q:v', '3', '-frames:v', '1', tmpJpg],
        { timeout: 10000 }
      );
      if (fs.existsSync(tmpJpg)) {
        const jpgBuf = fs.readFileSync(tmpJpg);
        try { fs.unlinkSync(tmpJpg); } catch { /* ignore */ }
        if (jpgBuf.length > 1024 && jpgBuf.length < origBuf.length) {
          return { buf: jpgBuf, mime: 'image/jpeg' };
        }
      }
    } catch {
      try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch { /* ignore */ }
    }
  }
  return { buf: origBuf, mime: origMime };
}

/**
 * Adapter gọi Motion & Lip-Sync Worker (chạy trên Google Colab/Kaggle T4 free hoặc máy local).
 * Giao thức đơn giản (1 URL duy nhất cho cả I2V di chuyển hành động + Lip-Sync mở miệng nói):
 *   GET  {url}/health  -> { ok: true, capabilities: ['i2v', 'lipsync'], gpu: '...' }
 *   POST {url}/animate -> body JSON { mode, prompt, motionEffect, durationSec, imageBase64, imageMime, audioBase64 }
 *                         response: binary video/mp4 (hoặc JSON { videoBase64 })
 */

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export async function checkMotionServerHealth(url) {
  const baseUrl = normalizeBaseUrl(url);
  if (!baseUrl) return { reachable: false, error: 'Chưa nhập URL.' };
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(5000)
    });
    const data = await res.json().catch(() => ({}));
    return {
      reachable: res.ok && Boolean(data.ok !== false),
      status: res.status,
      gpu: data.gpu || '',
      lipsyncEngine: data.lipsyncEngine || '',
      accelerators: Array.isArray(data.accelerators) ? data.accelerators : [],
      presets: Array.isArray(data.presets) ? data.presets : [],
      capabilities: Array.isArray(data.capabilities) ? data.capabilities : []
    };
  } catch (err) {
    return { reachable: false, error: err.message };
  }
}

export function pickShotMotionMode(shot, configuredMode = 'auto') {
  if (['lipsync', 'i2v', 'both'].includes(configuredMode)) return configuredMode;
  const cam = String(shot?.cameraType || '').toLowerCase();
  const prompt = String(shot?.visualPrompt || '').toLowerCase();
  const text = `${cam} ${prompt}`;
  const isCloseUp = /cận cảnh|close[- ]?up|qua vai|over[- ]?the[- ]?shoulder/i.test(cam);
  const isAction = !isCloseUp && (/toàn cảnh|hành động|rượt đuổi|chạy|đánh nhau|bước đi|\b(wide|action|walking|running|fighting|chase)\b/i.test(text));
  // Luôn chạy Wan2.1-I2V chế độ 'both' (CFG êm 4.2) cho cảnh đối thoại/cận mặt để không vỡ mặt cuối clip.
  if (isAction) return 'i2v';
  return 'both';
}

const EMOTION_ACTING = {
  angry: 'frowning intensely with tense jaw and sharp gaze',
  cold: 'calm icy gaze, slight confident chin raise, composed posture',
  calm: 'natural composed expression, soft blinking, steady gaze',
  shocked: 'eyes widening in disbelief, subtle step back, tense expression',
  smug: 'arrogant smirk, slight eyebrow raise, condescending head tilt',
  sad: 'eyes glistening with sorrow, lowered gaze, heavy breathing'
};

export function buildMotionPrompt(shot, effectiveMode, style = 'drama') {
  let explicit = String(shot?.motionPrompt || '').trim();
  if (style !== 'action' && explicit) {
    // Tránh từ khóa rung mạnh ở cảnh đối thoại/cận mặt khiến Wan2.1 làm méo mặt cuối clip
    explicit = explicit.replace(/\b(subtle\s+)?dramatic\s+shake\b|\bcamera\s+shake\b|\bshaky\s+camera\b/gi, 'steady subtle cinematic framing');
  }
  const beat = String(shot?.actionBeat || '').trim();
  const emo = EMOTION_ACTING[String(shot?.emotion || '').toLowerCase()] || EMOTION_ACTING.calm;
  const camMove = {
    zoom_in: 'smooth slow camera push-in',
    zoom_out: 'smooth slow camera pull-back',
    pan_left: 'gentle cinematic pan left',
    pan_right: 'gentle cinematic pan right',
    shake: style === 'action' ? 'dynamic tracking handheld camera with kinetic energy' : 'subtle tense steady cinematic framing'
  }[shot?.motionEffect] || 'smooth cinematic camera motion';

  const parts = [];
  if (explicit) parts.push(explicit);
  if (beat && !explicit.toLowerCase().includes(beat.slice(0, 15).toLowerCase())) parts.push(beat);
  if (parts.length === 0) {
    parts.push(
      effectiveMode === 'i2v' || style === 'action'
        ? 'dynamic full-body movement, fast decisive action, flowing hair and clothes, reactive background energy'
        : 'character speaks expressively with clear natural lip movement, natural eye blinking, micro eyebrow motion, subtle breathing and hand gestures'
    );
  }
  const speakerCount = Array.isArray(shot?.characterIds) && shot.characterIds.length > 0 ? shot.characterIds.length : 1;
  if (speakerCount >= 2) {
    parts.push('the speaking character talks expressively with clear lip movement and hand gestures while the other character reacts with natural eye movement and blinking');
  }
  if (style === 'action') {
    parts.push('high-speed fluid anime/CG action physics, impactful kinetic motion, billowing fabric');
  } else {
    parts.push('natural eye blinking, subtle micro-expressions, alive eyes, smooth breathing, stable facial proportions, controlled camera distance');
  }
  parts.push(emo, camMove, 'consistent character face, fluid 30fps cinematic animation');
  return parts.join(', ');
}

export const MOTION_QUALITY_PRESETS = {
  fast: { quality: 'fast', steps: 14, maxFrames: 49, label: 'Nhanh (~35s/cảnh)' },
  balanced: { quality: 'balanced', steps: 20, maxFrames: 65, label: 'Cân bằng (~50s/cảnh)' },
  high: { quality: 'high', steps: 26, maxFrames: 81, label: 'Nét cao (~65s/cảnh)' }
};

export function resolveMotionPreset(quality = 'balanced', durationSec = 4) {
  const key = String(quality || 'balanced').toLowerCase();
  const preset = MOTION_QUALITY_PRESETS[key] || MOTION_QUALITY_PRESETS.balanced;
  const baseFrames = durationSec <= 3.3 ? 49 : durationSec <= 4.4 ? 65 : 81;
  return {
    quality: preset.quality,
    steps: preset.steps,
    numFrames: Math.min(baseFrames, preset.maxFrames)
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function saveVideoResponse(res, outputPath) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const data = await res.json();
    if (!data?.videoBase64) throw new Error('Motion Worker không trả về videoBase64.');
    fs.writeFileSync(outputPath, Buffer.from(data.videoBase64, 'base64'));
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) throw new Error('Motion Worker trả về file video rỗng.');
    fs.writeFileSync(outputPath, buf);
  }
}

export function inferSpeakerPosition(shot) {
  const explicit = String(shot?.speakerPosition || '').toLowerCase().trim();
  if (['left', 'right', 'center'].includes(explicit)) return explicit;
  const vp = String(shot?.visualPrompt || '').toLowerCase();
  const speaker = String(shot?.speakerName || '').trim().toLowerCase();
  if (!vp) return 'auto';
  if (speaker) {
    const esc = speaker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`${esc}[^.]{0,55}\\b(on the left|left side|bên trái)\\b`, 'i').test(vp)) return 'left';
    if (new RegExp(`${esc}[^.]{0,55}\\b(on the right|right side|bên phải)\\b`, 'i').test(vp)) return 'right';
    if (new RegExp(`${esc}[^.]{0,55}\\b(center|foreground|middle|chính giữa)\\b`, 'i').test(vp)) return 'center';
  }
  if (/over[- ]?the[- ]?shoulder|qua vai/i.test(String(shot?.cameraType || '') + ' ' + vp)) return 'auto';
  return 'auto';
}

export async function animateShotWithWorker({
  serverUrl,
  motionMode = 'auto',
  motionQuality = 'balanced',
  style = 'drama',
  shot,
  imagePath,
  voicePath = null,
  outputPath,
  onProgress = null
}) {
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl) return null;

  const { buf: imgBuf, mime: imageMime } = await loadCompressedImageForUpload(imagePath);
  const hasAudio = Boolean(voicePath && fs.existsSync(voicePath));
  const audioBase64 = hasAudio ? fs.readFileSync(voicePath).toString('base64') : null;
  let effectiveMode = pickShotMotionMode(shot, motionMode);
  if (!hasAudio && effectiveMode === 'lipsync') effectiveMode = 'i2v';
  const durationSec = Math.max(1.5, Math.min(8, Number(shot.durationSec) || 4));
  const preset = resolveMotionPreset(motionQuality, durationSec);

  const payload = JSON.stringify({
    mode: effectiveMode,
    style,
    quality: preset.quality,
    steps: preset.steps,
    numFrames: preset.numFrames,
    guidance: typeof shot?.motionGuidance === 'number' ? shot.motionGuidance : null,
    speakerCount: Array.isArray(shot?.characterIds) && shot.characterIds.length > 0 ? shot.characterIds.length : 1,
    speakerPosition: inferSpeakerPosition(shot),
    prompt: buildMotionPrompt(shot, effectiveMode, style),
    motionEffect: shot.motionEffect || 'zoom_in',
    durationSec,
    imageBase64: imgBuf.toString('base64'),
    imageMime,
    audioBase64
  });

  // 1. Ưu tiên Async Job Polling (/animate/submit -> /animate/status -> /animate/result) với tự retry khi mạng chập chờn
  let submitRes = null;
  let lastSubmitErr = null;
  for (let sTry = 1; sTry <= 2; sTry++) {
    try {
      submitRes = await fetch(`${baseUrl}/animate/submit`, {
        method: 'POST',
        signal: AbortSignal.timeout(35000),
        headers: { 'Content-Type': 'application/json' },
        body: payload
      });
      if (submitRes.ok || submitRes.status === 404 || submitRes.status < 500) break;
      lastSubmitErr = new Error(`HTTP ${submitRes.status}`);
    } catch (e) {
      lastSubmitErr = e;
    }
    if (sTry < 2) await sleep(2000);
  }
  if (!submitRes) throw lastSubmitErr || new Error('Không gửi được job tới Motion Worker.');

  if (submitRes.ok) {
    const sub = await submitRes.json().catch(() => ({}));
    const jobId = sub?.jobId;
    if (!jobId) throw new Error('Motion Worker không trả về jobId.');
    if (typeof onProgress === 'function') {
      try { onProgress({ status: 'queued', stage: 'queued', elapsedSec: 0 }); } catch { /* ignore */ }
    }

    const deadline = Date.now() + 10 * 60 * 1000; // tối đa 10 phút/cảnh
    let consecutiveNetErr = 0;
    while (Date.now() < deadline) {
      await sleep(3000);
      let stRes;
      try {
        stRes = await fetch(`${baseUrl}/animate/status/${encodeURIComponent(jobId)}`, {
          signal: AbortSignal.timeout(15000)
        });
        consecutiveNetErr = 0;
      } catch (netErr) {
        consecutiveNetErr++;
        if (consecutiveNetErr >= 5) {
          throw new Error(`Mất kết nối khi chờ Motion Worker: ${netErr.message}`);
        }
        continue;
      }
      if (!stRes.ok) {
        if (stRes.status === 404) throw new Error('Motion Worker mất job (có thể Colab vừa restart).');
        continue;
      }
      const st = await stRes.json().catch(() => ({}));
      if (typeof onProgress === 'function') {
        try {
          onProgress({
            status: st.status || 'running',
            stage: st.stage || st.status || 'running',
            elapsedSec: Number(st.elapsedSec) || 0
          });
        } catch { /* ignore */ }
      }
      if (st.status === 'error') {
        throw new Error(`Motion Worker lỗi render: ${st.error || 'Lỗi không xác định'}`);
      }
      if (st.status === 'done') {
        // Tự thử tải lại tối đa 3 lần nếu Cloudflare rớt gói giữa chừng (không phải render GPU lại!)
        let lastDlErr = null;
        for (let dlTry = 1; dlTry <= 3; dlTry++) {
          try {
            const dlRes = await fetch(`${baseUrl}/animate/result/${encodeURIComponent(jobId)}`, {
              signal: AbortSignal.timeout(90000)
            });
            if (!dlRes.ok) {
              const errText = await dlRes.text().catch(() => '');
              throw new Error(`Tải kết quả Motion Worker lỗi HTTP ${dlRes.status}: ${errText.slice(0, 180)}`);
            }
            await saveVideoResponse(dlRes, outputPath);
            return { outputPath, modeUsed: effectiveMode };
          } catch (dlErr) {
            lastDlErr = dlErr;
            if (dlTry < 3) await sleep(2000 * dlTry);
          }
        }
        throw lastDlErr || new Error('Không tải được clip kết quả từ Motion Worker.');
      }
    }
    throw new Error('Hết thời gian chờ Motion Worker (quá 10 phút).');
  }

  // 2. Fallback cho worker cũ chưa có /animate/submit (trả 404)
  if (submitRes.status !== 404) {
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`Motion Worker HTTP ${submitRes.status}: ${errText.slice(0, 200)}`);
  }

  const res = await fetch(`${baseUrl}/animate`, {
    method: 'POST',
    signal: AbortSignal.timeout(480000),
    headers: { 'Content-Type': 'application/json' },
    body: payload
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Motion Worker HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  await saveVideoResponse(res, outputPath);
  return { outputPath, modeUsed: effectiveMode };
}
