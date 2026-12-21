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

async function extractRefBridgeBase64(refPath) {
  if (!refPath || !fs.existsSync(refPath)) return null;
  const tmpJpg = `${refPath}.bridge_${Date.now()}.jpg`;
  const isVideo = /\.(mp4|mov|mkv|webm)$/i.test(refPath);
  const args = isVideo
    ? ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', '-0.18', '-i', refPath, '-frames:v', '1', '-vf', 'scale=160:-2', '-q:v', '5', tmpJpg]
    : ['-y', '-hide_banner', '-loglevel', 'error', '-i', refPath, '-frames:v', '1', '-vf', 'scale=160:-2', '-q:v', '5', tmpJpg];
  try {
    await execFileAsync('ffmpeg', args, { timeout: 8000 });
    if (fs.existsSync(tmpJpg)) {
      const buf = fs.readFileSync(tmpJpg);
      try { fs.unlinkSync(tmpJpg); } catch { /* ignore */ }
      if (buf.length > 256 && buf.length < 150 * 1024) {
        return buf.toString('base64');
      }
    }
  } catch {
    try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch { /* ignore */ }
  }
  return null;
}

export async function analyzeFaceWithWorker(serverUrl, imagePath) {
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl || !imagePath || !fs.existsSync(imagePath)) return null;
  try {
    const { buf } = await loadCompressedImageForUpload(imagePath);
    const res = await fetch(`${baseUrl}/analyze-face`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: buf.toString('base64') })
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.ok ? data : null;
  } catch {
    return null;
  }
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
  const dlg = String(shot?.dialogueText || shot?.subtitleText || '').trim();
  const isSilentShot = Boolean(shot?.isSilent) || !dlg || dlg === '...' || dlg === '…';
  // Cảnh không thoại (thiết lập bối cảnh / phản ứng ánh mắt / NPC): luôn dùng thuần Wan2.1 I2V, không ép nhép miệng!
  if (isSilentShot) return 'i2v';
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

// Diễn xuất điện ảnh kìm nén, chân thực (Grounded Cinema Acting — tuyệt đối tránh nhe răng gầm gừ hay trợn mắt quá lố trên Wan2.1!)
const EMOTION_ACTING = {
  angry: 'starts with a stern controlled stare, brows knit firmly with restrained tension, speaking intently without baring teeth',
  cold: 'holds a calm unblinking stare, blinks slowly once, eyes narrow subtly with icy composure',
  calm: 'natural soft blink, relaxed shoulder breathing, speaking steadily with grounded human presence',
  shocked: 'freezes half a beat in quiet disbelief, eyes widen slightly while staying locked on the other person, quick tense breath',
  shock: 'freezes half a beat in quiet disbelief, eyes widen slightly while staying locked on the other person, quick tense breath',
  smug: 'starts neutral, one eyebrow lifts slightly with a subtle restrained half-smile and calm mocking gaze',
  smirk: 'starts neutral, one eyebrow lifts slightly with a subtle restrained half-smile and calm mocking gaze',
  sad: 'holds back emotion, lower eyelids soften as gaze dips briefly before looking back with quiet sorrow',
  cry: 'fights back tears, eyes glisten softly with a trembling breath and quiet emotional vulnerability',
  fear: 'tenses slightly, anxious eyes locked cautiously ahead, shallow nervous breath with defensive shoulder posture',
  whisper: 'leans subtly closer, focused intimate eyes locked on listener, lips moving gently with hushed urgency',
  happy: 'gaze softens warmly, eyes crinkle naturally at the corners as a relaxed genuine smile blooms softly'
};

// Lọc sạch các cụm từ dễ khiến Wan2.1 bịa cánh tay/ngón tay đấm vào mặt, quay ngược trái-phải hoặc nhe răng quái vật!
export function sanitizeMotionPromptForWan(rawPrompt = '', { isActionShot = false } = {}) {
  let text = String(rawPrompt || '').trim();
  if (!text) return '';

  // 1. Trị lỗi ngược hướng "snapping left/right" (screen-left vs character-left làm nhân vật quay mặt lơ nhau!)
  text = text.replace(
    /\b(?:head\s+)?(?:snapping|snaps?|jerks?|whips?)\s+(?:his\s+|her\s+)?(?:head\s+)?(?:to\s+the\s+)?(?:left|right)\b/gi,
    'turns gaze sharply toward the other person'
  );

  // 2. Trị lỗi nhe răng gầm gừ như quái vật trên Wan2.1 ("aggressive sneer + jaw clenching")
  text = text.replace(/\b(?:an?\s+)?(?:aggressive|cruel|vicious|fierce|angry|mocking)?\s*sneer(?:s|ing)?\b/gi, 'stern cold frown');
  text = text.replace(/\b(?:snarl(?:s|ing)?|bar(?:e|es|ing)\s+(?:his\s+|her\s+)?teeth|grit(?:s|ting)?\s+(?:his\s+|her\s+)?teeth)\b/gi, 'tense stern expression');
  text = text.replace(/\b(?:jaw\s+clench(?:es|ing)|clench(?:es|ing)\s+(?:his\s+|her\s+)?jaw)\b/gi, 'tense composed gaze');
  text = text.replace(/\bnostrils?\s+flar(?:e|es|ing)\b/gi, 'intense focused eyes');

  // 3. Trong cảnh đối thoại/thiết lập (không phải hành động đánh nhau), CẤM Wan2.1 tự bịa tay chọc ngón/vung tay từ hư không!
  if (!isActionShot) {
    text = text.replace(
      /\b(?:and\s+)?(?:jabs?|points?|wags?|shakes?|thrusts?)\s+(?:one\s+|a\s+|his\s+|her\s+)?(?:rigid\s+|angry\s+)?(?:index\s+)?finger\s*(?:sharply|aggressively|angrily|downward|forward|at\s+[\w\s']+)?\b/gi,
      'with tense intimidating posture'
    );
    text = text.replace(
      /\b(?:raises?|lifts?|waves?)\s+(?:his\s+|her\s+)?(?:right\s+|left\s+)?(?:hand|arm|fist)\s*(?:threateningly|sharply|wildly|abruptly)?\b/gi,
      'shifts shoulders tensely'
    );
    text = text.replace(/\b(?:lunges?|pounces?)\s+forward\b/gi, 'leans forward slowly');
    text = text.replace(/\b(?:subtle\s+)?dramatic\s+shake\b|\bcamera\s+shake\b|\bshaky\s+camera\b/gi, 'steady organic camera breath');
  }

  return text
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;]+|[\s,.;]+$/g, '')
    .trim();
}

const VISUAL_MOTION_STYLES = {
  anime: '2D anime cel animation, smooth sakuga motion, preserve crisp 2D linework and flat cel shading',
  donghua: 'high-end Chinese 3D donghua CG animation, Unreal Engine 5 cinematic movie render, preserve luminous porcelain 3D CG face and silky flowing hair',
  kdrama: '' // Wan2.1 tự nhiên nhất ở live-action khi không bị nhồi thêm chữ thừa
};

function inferAmbientWorldMotion(shot, visualPreset = '') {
  const ctx = `${shot?.visualPrompt || ''} ${shot?.motionPrompt || ''} ${shot?.narrativeBeat || ''}`.toLowerCase();
  const isDonghua = String(visualPreset || '').toLowerCase() === 'donghua';
  const donghuaFlourish = isDonghua
    ? (/(?:hanfu|robe|silk|ribbon|palace|shrine|sword|immortal|cổ trang|tiên|kiếm|lụa|tông môn)/i.test(ctx)
      ? ', silky fine hair strands and silk ribbons drifting gracefully in breeze, subtle floating luminous light motes, ethereal volumetric rim light'
      : ', silky fine hair strands swaying gently in breeze, subtle luminous atmospheric light motes, refined 3D rim light shimmer')
    : '';

  if (/(?:rain|storm|umbrella|wet street|mưa)/i.test(ctx)) {
    return `falling rain streaks with wet reflections, gentle wind moving hair and coat, drifting street bokeh${donghuaFlourish}`;
  }
  if (/(?:shrine|palace|temple|sword|cultivat|sect|ancient|fantasy|hanfu|cổ trang|tông môn|kiếm|tiên)/i.test(ctx)) {
    return `drifting incense mist and warm lantern shimmer, gentle breeze rippling robes and loose hair${donghuaFlourish}`;
  }
  if (/(?:street|sidewalk|city|road|car|traffic|scooter|motorbike|night|neon|alley|building|phố|đường|xe)/i.test(ctx)) {
    return `soft bokeh car headlights gliding in background, blurred passersby moving past, warm streetlamps, night breeze ruffling hair${donghuaFlourish}`;
  }
  if (/(?:office|boardroom|conference|skyscraper|corporate|desk|văn phòng|công ty|phòng họp)/i.test(ctx)) {
    return `faint city traffic outside glass window, subtle blurred office staff in distance, floating sunlit dust motes, soft hair sway${donghuaFlourish}`;
  }
  if (/(?:cafe|coffee|restaurant|banquet|party|hotel|lobby|bar|tiệc|nhà hàng|quán)/i.test(ctx)) {
    return `blurred background guests moving naturally out of focus, warm lamp bokeh shimmer, gentle fabric sway${donghuaFlourish}`;
  }
  if (/(?:sun|sunlight|park|garden|tree|wind|rooftop|outdoor|sky|beach|nắng|gió|sân thượng|công viên)/i.test(ctx)) {
    return `warm golden sunbeams shifting through swaying leaves, gentle breeze ruffling hair and clothes${donghuaFlourish}`;
  }
  return `lived-in background depth with soft ambient light shift, floating dust motes, gentle hair and shoulder breathing${donghuaFlourish}`;
}

const EMOTION_CAMERA_BREATH = {
  angry: 'subtle organic handheld camera breath, slow tense dolly-in',
  shocked: 'subtle reactive handheld breath, gentle lens push-in',
  shock: 'subtle reactive handheld breath, gentle lens push-in',
  fear: 'anxious subtle handheld breath, slight creeping depth shift',
  cold: 'ultra-smooth slow dolly-in with 35mm depth parallax',
  smug: 'smooth confident slow dolly-in with crisp rim light',
  smirk: 'smooth confident slow dolly-in with crisp rim light',
  whisper: 'intimate slow creeping dolly-in with soft foreground parallax',
  sad: 'gentle melancholic slow push-in with organic camera breath',
  cry: 'tender slow emotional push-in with organic handheld breath',
  happy: 'fluid airy cinema camera glide with warm sunlit parallax',
  calm: 'steady organic cinema camera breath with subtle 35mm parallax'
};

function inferEyelineCue(shot, isSilent = false) {
  const count = Array.isArray(shot?.characterIds) ? shot.characterIds.length : 1;
  const pos = String(shot?.speakerPosition || 'auto').toLowerCase();
  if (count >= 2) {
    if (isSilent) {
      return 'both people keep eye contact with each other, never looking at the camera, reacting naturally with subtle posture and eye focus';
    }
    if (pos === 'left') {
      return 'the person on the left speaks while looking directly at the person on the right, never looking at the camera, while the person on the right listens intently';
    }
    if (pos === 'right') {
      return 'the person on the right speaks while looking directly at the person on the left, never looking at the camera, while the person on the left listens intently';
    }
    return 'speaking person talks while looking naturally at the other person, never looking at the camera';
  }
  return 'gaze stays naturally off-camera toward conversation partner, never staring directly into the camera lens';
}

const EMOTION_LABEL_EN = {
  angry: 'tense anger',
  cold: 'icy composure',
  calm: 'quiet calm',
  shocked: 'stunned shock',
  shock: 'stunned shock',
  smug: 'confident amusement',
  smirk: 'confident amusement',
  sad: 'heavy sorrow',
  cry: 'tearful vulnerability',
  fear: 'anxious tension',
  whisper: 'hushed urgency',
  happy: 'warm relief'
};

export function buildMotionPrompt(shot, effectiveMode, style = 'drama', visualPreset = '', continuity = {}) {
  const camLower = String(shot?.cameraType || '').toLowerCase();
  const isActionShot = style === 'action' || /hành động|action|fight|combat|chase/i.test(camLower);
  const explicit = sanitizeMotionPromptForWan(shot?.motionPrompt || '', { isActionShot });
  const beat = sanitizeMotionPromptForWan(shot?.actionBeat || '', { isActionShot });
  const emoKey = String(shot?.emotion || '').toLowerCase();
  const emoArc = EMOTION_ACTING[emoKey] || EMOTION_ACTING.calm;
  const emoCam = EMOTION_CAMERA_BREATH[emoKey] || EMOTION_CAMERA_BREATH.calm;
  const ambientWorld = inferAmbientWorldMotion(shot, visualPreset);
  const dlg = String(shot?.dialogueText || shot?.subtitleText || '').trim();
  const isSilent = Boolean(shot?.isSilent) || !dlg || dlg === '...' || dlg === '…';
  const eyeline = inferEyelineCue(shot, isSilent);

  // Emotional Continuity: nối liền dư âm tâm lý từ cảnh trước sang đầu cảnh này (không bị reset mặt đơ ở mỗi cú cắt cảnh)
  const prevEmoKey = String(continuity?.prevEmotion || '').toLowerCase();
  const prevLabel = EMOTION_LABEL_EN[prevEmoKey];
  let emoCue = emoArc;
  if (prevLabel) {
    if (prevEmoKey === emoKey && continuity?.sameSpeaker) {
      emoCue = `carrying lingering ${prevLabel}, ${emoArc}`;
    } else if (prevEmoKey !== emoKey) {
      emoCue = `shifting smoothly from ${prevLabel}, ${emoArc}`;
    }
  }

  // Tinh gọn ~65-90 từ vàng (tránh loãng & tránh cộng dồn 2 lớp cơ mặt gây nhe răng/quá lố trên Wan2.1!)
  const parts = [];
  const mediumLock = VISUAL_MOTION_STYLES[String(visualPreset || '').toLowerCase()];
  if (mediumLock) parts.push(mediumLock);

  if (eyeline) parts.push(eyeline);

  if (explicit) {
    parts.push(explicit);
    // Đã có motionPrompt chi tiết -> chỉ gắn neo diễn xuất kìm nén (KHÔNG nhồi chồng thêm EMOTION_ACTING gây over-acting!)
    parts.push(
      isSilent
        ? 'restrained realistic facial acting, natural blinking, grounded body weight'
        : 'grounded natural speaking expression, subtle blinking, realistic controlled body language'
    );
  } else if (beat) {
    parts.push(beat);
    parts.push(emoCue);
  } else if (effectiveMode === 'i2v' && isActionShot) {
    parts.push('fluid decisive full-body movement, realistic momentum, hair and clothing responding naturally');
    parts.push(emoCue);
  } else if (isSilent) {
    parts.push('silent cinematic acting, subtle organic head movement and chest breathing, natural blinking');
    parts.push(emoCue);
  } else {
    parts.push('organic human speech rhythm, relaxed natural lip movement, subtle head tilt and grounded posture');
    parts.push(emoCue);
  }

  parts.push(ambientWorld);

  const camMove = {
    zoom_in: emoCam,
    zoom_out: 'smooth slow camera pull-back revealing living background depth',
    pan_left: 'gentle cinematic pan left with organic handheld breath',
    pan_right: 'gentle cinematic pan right with organic handheld breath',
    shake: isActionShot ? 'dynamic handheld tracking camera with realistic inertia' : emoCam
  }[shot?.motionEffect] || emoCam;
  parts.push(camMove);

  parts.push('authentic candid film footage, physically logical human motion');
  return parts.filter(Boolean).join(', ');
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
  visualPreset = '',
  prevEmotion = '',
  sameSpeaker = false,
  shot,
  imagePath,
  refFramePath = null,
  voicePath = null,
  outputPath,
  onProgress = null
}) {
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl) return null;

  const { buf: imgBuf, mime: imageMime } = await loadCompressedImageForUpload(imagePath);
  const refFrameBase64 = refFramePath ? await extractRefBridgeBase64(refFramePath) : null;
  const hasAudio = Boolean(voicePath && fs.existsSync(voicePath));
  const audioBase64 = hasAudio ? fs.readFileSync(voicePath).toString('base64') : null;
  let effectiveMode = pickShotMotionMode(shot, motionMode);
  if (!hasAudio && effectiveMode === 'lipsync') effectiveMode = 'i2v';
  const durationSec = Math.max(1.5, Math.min(8, Number(shot.durationSec) || 4));
  const preset = resolveMotionPreset(motionQuality, durationSec);

  const payload = JSON.stringify({
    mode: effectiveMode,
    style,
    visualPreset: String(visualPreset || ''),
    quality: preset.quality,
    steps: preset.steps,
    numFrames: preset.numFrames,
    guidance: typeof shot?.motionGuidance === 'number' ? shot.motionGuidance : null,
    speakerCount: Array.isArray(shot?.characterIds) && shot.characterIds.length > 0 ? shot.characterIds.length : 1,
    speakerPosition: inferSpeakerPosition(shot),
    prompt: buildMotionPrompt(shot, effectiveMode, style, visualPreset, { prevEmotion, sameSpeaker }),
    motionEffect: shot.motionEffect || 'zoom_in',
    durationSec,
    imageBase64: imgBuf.toString('base64'),
    imageMime,
    refFrameBase64,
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
