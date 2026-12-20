import fs from 'node:fs';
import path from 'node:path';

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
  const isAction = shot?.motionEffect === 'shake' || /toàn cảnh|hành động|rượt đuổi|chạy|đánh nhau|bước đi|\b(wide|action|walking|running|fighting|chase)\b/i.test(text);
  // Luôn chạy Wan2.1-I2V trước cho cảnh cận mặt ('both') để có chớp mắt, quay đầu, cử động tự nhiên;
  // tuyệt đối không chạy Wav2Lip trực tiếp lên ảnh tĩnh (gây đơ tượng hoặc lỗi 500 rơi về Ken Burns).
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
  const explicit = String(shot?.motionPrompt || '').trim();
  const beat = String(shot?.actionBeat || '').trim();
  const emo = EMOTION_ACTING[String(shot?.emotion || '').toLowerCase()] || EMOTION_ACTING.calm;
  const camMove = {
    zoom_in: 'smooth slow camera push-in',
    zoom_out: 'smooth slow camera pull-back',
    pan_left: 'gentle cinematic pan left',
    pan_right: 'gentle cinematic pan right',
    shake: 'dynamic tracking handheld camera with kinetic energy'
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
    parts.push('natural eye blinking, subtle micro-expressions, alive eyes, smooth breathing');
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

export async function animateShotWithWorker({
  serverUrl,
  motionMode = 'auto',
  motionQuality = 'balanced',
  style = 'drama',
  shot,
  imagePath,
  voicePath = null,
  outputPath
}) {
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl) return null;

  const imgBuf = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const imageMime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  const hasAudio = Boolean(voicePath && fs.existsSync(voicePath));
  const audioBase64 = hasAudio ? fs.readFileSync(voicePath).toString('base64') : null;
  let effectiveMode = pickShotMotionMode(shot, motionMode);
  if (!hasAudio && effectiveMode === 'lipsync') effectiveMode = 'i2v';
  const durationSec = Math.max(1.5, Math.min(8, Number(shot.durationSec) || 4));
  const preset = resolveMotionPreset(motionQuality, durationSec);

  const res = await fetch(`${baseUrl}/animate`, {
    method: 'POST',
    signal: AbortSignal.timeout(480000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: effectiveMode,
      style,
      quality: preset.quality,
      steps: preset.steps,
      numFrames: preset.numFrames,
      speakerCount: Array.isArray(shot?.characterIds) && shot.characterIds.length > 0 ? shot.characterIds.length : 1,
      prompt: buildMotionPrompt(shot, effectiveMode, style),
      motionEffect: shot.motionEffect || 'zoom_in',
      durationSec,
      imageBase64: imgBuf.toString('base64'),
      imageMime,
      audioBase64
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Motion Worker HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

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
  return { outputPath, modeUsed: effectiveMode };
}
