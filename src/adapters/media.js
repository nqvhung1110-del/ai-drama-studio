import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, resolveVisualProfile } from '../store.js';
import { enqueueRaw } from './bridge.js';
import { animateShotWithWorker, analyzeFaceWithWorker } from './lipsync.js';

const execFileAsync = promisify(execFile);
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

async function aiStudioGenerateImage({ prompt, outputPath, settings, visualProfile = null, refImages = [] }) {
  const hasRef = refImages.length > 0;
  const consistencyNote = hasRef
    ? ' Keep the EXACT same character face, hairstyle, age, and outfit from the attached reference portrait.'
    : '';
  const styleText = visualProfile?.stylePrompt || settings.imageStyle || '';
  const full = `Generate a high quality vertical 9:16 image (not text).${consistencyNote} ${prompt}. Style: ${styleText}`;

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

const forgeCapsCache = new Map();
let forgeQueueTail = Promise.resolve();

function enqueueForgeJob(fn) {
  const next = forgeQueueTail.then(fn, fn);
  forgeQueueTail = next.catch(() => {});
  return next;
}

const _pngCrcTable = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  let c = 0xffffffff;
  for (let i = 0; i < crcInput.length; i++) c = _pngCrcTable[(c ^ crcInput[i]) & 0xff] ^ (c >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

const _splitMaskCache = new Map();
function buildSplitMaskPngBase64(side = 'left', width = 64, height = 112) {
  const key = `${side}_${width}x${height}`;
  if (_splitMaskCache.has(key)) return _splitMaskCache.get(key);
  // Tạo mask xám mượt (feathered) chia nửa trái/phải cho Dual IP-Adapter (vùng trắng = khóa mặt nhân vật đó)
  const raw = Buffer.alloc(height * (1 + width));
  const fadeStart = Math.floor(width * 0.44);
  const fadeEnd = Math.ceil(width * 0.56);
  const span = Math.max(1, fadeEnd - fadeStart);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      let val;
      if (x <= fadeStart) val = 255;
      else if (x >= fadeEnd) val = 0;
      else val = Math.round(255 * (1 - (x - fadeStart) / span));
      if (side === 'right') val = 255 - val;
      raw[rowOff + 1 + x] = val;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 0; // grayscale
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  const b64 = png.toString('base64');
  _splitMaskCache.set(key, b64);
  return b64;
}

async function getForgeCapabilities(baseUrl, { force = false } = {}) {
  const cached = forgeCapsCache.get(baseUrl);
  if (cached && !force && Date.now() - cached.at < 5 * 60 * 1000) return cached.data;

  const fetchJson = async (p, timeoutMs = 4000) => {
    try {
      const res = await fetch(`${baseUrl}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  };

  if (force) {
    try {
      await Promise.all([
        fetch(`${baseUrl}/sdapi/v1/refresh-loras`, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {}),
        fetch(`${baseUrl}/sdapi/v1/refresh-checkpoints`, { method: 'POST', signal: AbortSignal.timeout(4000) }).catch(() => {})
      ]);
    } catch { /* ignore */ }
  }

  const [scripts, cnModels, cnModules, sdModels, options, upscalers, loras] = await Promise.all([
    fetchJson('/sdapi/v1/scripts'),
    fetchJson('/controlnet/model_list'),
    fetchJson('/controlnet/module_list'),
    fetchJson('/sdapi/v1/sd-models'),
    fetchJson('/sdapi/v1/options'),
    fetchJson('/sdapi/v1/upscalers'),
    fetchJson('/sdapi/v1/loras')
  ]);

  const txtScripts = (scripts?.txt2img || []).map((s) => String(s || '').toLowerCase());
  const hasAdetailer = txtScripts.some((s) => s.includes('adetailer'));
  const hasControlnet = txtScripts.some((s) => s.includes('controlnet'));
  const hasPag = txtScripts.some((s) => s.includes('perturbedattentionguidance'));

  const modelList = Array.isArray(cnModels?.model_list) ? cnModels.model_list : [];
  const ipFaceModel =
    modelList.find((m) => /ip-adapter-plus-face.*sdxl/i.test(m)) ||
    modelList.find((m) => /ip-adapter.*face/i.test(m)) ||
    modelList.find((m) => /ip-adapter/i.test(m)) ||
    null;

  const moduleList = Array.isArray(cnModules?.module_list) ? cnModules.module_list : [];
  const ipFaceModule =
    moduleList.find((m) => /^CLIP-ViT-H \(IPAdapter\)$/i.test(m)) ||
    moduleList.find((m) => /^InsightFace\+CLIP-H \(IPAdapter\)$/i.test(m)) ||
    moduleList.find((m) => /clip.*vit.*h.*ip-?adapter/i.test(m)) ||
    moduleList.find((m) => /^ip-adapter_clip_sdxl_plus_vith$/i.test(m)) ||
    moduleList.find((m) => /ip-?adapter.*sdxl.*plus.*vith/i.test(m)) ||
    moduleList.find((m) => /ip-?adapter/i.test(m)) ||
    null;

  const checkpointRecords = Array.isArray(sdModels)
    ? sdModels.map((m) => ({ name: m.model_name || '', title: m.title || m.model_name || '' })).filter((m) => m.title)
    : [];
  const checkpoints = checkpointRecords.map((m) => m.title);

  const upscalerNames = Array.isArray(upscalers) ? upscalers.map((u) => u.name).filter(Boolean) : [];
  const bestUpscaler =
    upscalerNames.find((u) => /4x[-_ ]?ultrasharp/i.test(u)) ||
    upscalerNames.find((u) => /r-esrgan\s*4x\+/i.test(u)) ||
    upscalerNames.find((u) => /esrgan/i.test(u)) ||
    upscalerNames.find((u) => /^latent\s*\(nearest-exact\)$/i.test(u)) ||
    upscalerNames.find((u) => /^latent$/i.test(u)) ||
    'Latent';

  const loraNames = Array.isArray(loras) ? loras.map((l) => l.name || l.alias).filter(Boolean) : [];
  const realismLora =
    loraNames.find((n) => /photorealistic[-_ ]?slider/i.test(n)) ||
    loraNames.find((n) => /real[-_ ]?skin|amateur.*photo|touch.*realism|add[-_ ]?detail[-_ ]?xl/i.test(n)) ||
    null;

  const data = {
    hasAdetailer,
    hasControlnet,
    hasPag,
    ipFaceModel,
    ipFaceModule,
    checkpoints,
    checkpointRecords,
    bestUpscaler,
    realismLora,
    currentCheckpoint: options?.sd_model_checkpoint || ''
  };
  forgeCapsCache.set(baseUrl, { at: Date.now(), data });
  return data;
}

function resolveForgeCheckpoint(requested, caps) {
  const want = String(requested || '').trim();
  if (!want) return null;
  const wantLow = want.toLowerCase().replace(/\.safetensors$/i, '');
  const curLow = String(caps.currentCheckpoint || '').toLowerCase();
  // Nếu model muốn dùng ĐÃ đang nằm trong VRAM rồi -> không gửi override_settings để tránh reload
  if (curLow && (curLow === want.toLowerCase() || curLow.includes(wantLow))) {
    return null;
  }
  const match = (caps.checkpointRecords || []).find((r) => {
    const t = r.title.toLowerCase();
    const n = r.name.toLowerCase();
    return t === want.toLowerCase() || n === wantLow || t.includes(wantLow) || n.includes(wantLow);
  });
  return match ? match.title : want;
}

export async function checkForgeHealth(url) {
  const baseUrl = (url || 'http://127.0.0.1:7862').replace(/\/+$/, '');
  try {
    const res = await fetch(`${baseUrl}/sdapi/v1/options`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { reachable: false, status: res.status };
    const caps = await getForgeCapabilities(baseUrl, { force: true });
    return {
      reachable: true,
      status: res.status,
      currentCheckpoint: caps.currentCheckpoint,
      checkpoints: caps.checkpoints,
      bestUpscaler: caps.bestUpscaler,
      realismLora: caps.realismLora,
      hasAdetailer: caps.hasAdetailer,
      hasIpAdapterFace: Boolean(caps.hasControlnet && caps.ipFaceModel && caps.ipFaceModule),
      ipFaceModel: caps.ipFaceModel,
      ipFaceModule: caps.ipFaceModule
    };
  } catch (err) {
    return { reachable: false, error: err.message };
  }
}

function isCloseupShot({ isPortrait = false, cameraType = '', speakerPosition = '', refCount = 0, useDmd2 = false }) {
  if (isPortrait) return true;
  if (/close|extreme|portrait|cận|chân dung/i.test(String(cameraType || ''))) return true;
  // Khi đang chạy 18 steps chuẩn (tắt DMD2), chỉ bật Hires.Fix ở cảnh cận thật sự để RTX 3050 4GB luôn xong trước Colab (0 giây chờ!)
  if (useDmd2 && speakerPosition === 'center' && refCount <= 1) return true;
  return false;
}

function isSingleFocusCloseup({ isPortrait = false, cameraType = '' }) {
  if (isPortrait) return true;
  const cam = String(cameraType || '').toLowerCase();
  if (!cam) return false;
  if (/(?:two-shot|2\s*người|đôi|toàn\s*cảnh|trung\s*cảnh|trung\s*cận|medium\s*close|wide|full\s*shot|group|establishing|qua\s*vai|over[\s-]*the[\s-]*shoulder)/i.test(cam)) {
    return false;
  }
  return /(?:cận\s*cảnh|đặc\s*tả|chân\s*dung|close[\s-]*up|extreme\s*close|portrait|reaction\s*close|phản\s*ứng|ánh\s*mắt)/i.test(cam);
}

function cleanPositivePromptForSdxl(rawText) {
  // CLIP trong SDXL KHÔNG hiểu từ "no" -> ghi "no cartoon, no 3D render, no text" trong positive prompt sẽ làm ảnh bị lôi ngược vào!
  return String(rawText || '')
    .replace(/\b(?:no|without)\s+(?:3d\s*render|cartoon|pixar\s*style|pixar|chibi|text|watermark|logo|subtitles?|blur|extra\s+\w+|deformed\s+\w+)\b/gi, '')
    .replace(/\bvertical\s*9\s*:\s*16\s*(?:film\s*frame|composition|aspect\s*ratio)?\b/gi, '')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;]+|[\s,.;]+$/g, '')
    .trim();
}

function shouldUseShotContinuity({ prevShot = null, currShot = null, prevImagePath = null, isCloseup = false, settings = {} }) {
  // Mặc định TẮT (chống bóng ma 3 đầu khi đổi số lượng nhân vật/góc máy); chỉ chạy khi người dùng chủ động bật
  if (settings.forgeShotContinuity !== true) return { use: false };
  if (!prevImagePath || !fs.existsSync(prevImagePath)) return { use: false };
  if (isCloseup && settings.forgeHiresCloseup !== false) return { use: false };

  // BẮT BUỘC cùng số lượng nhân vật giữa 2 cảnh -> tuyệt đối không tạo bóng ma thừa đầu!
  const prevChars = Array.isArray(prevShot?.characterIds) ? prevShot.characterIds.length : 0;
  const currChars = Array.isArray(currShot?.characterIds) ? currShot.characterIds.length : 0;
  if (prevChars > 0 && currChars > 0 && prevChars !== currChars) return { use: false };

  const currText = `${currShot?.visualPrompt || ''} ${currShot?.narrativeBeat || ''}`.toLowerCase();
  const prevText = `${prevShot?.visualPrompt || ''} ${prevShot?.narrativeBeat || ''}`.toLowerCase();
  if (/(?:flashback|meanwhile|next morning|hours later|years later|cut to another|different room|exterior|street|rooftop)/i.test(currText) &&
      !/(?:exterior|street|rooftop)/i.test(prevText)) {
    return { use: false };
  }
  return {
    use: true,
    denoisingStrength: 0.78
  };
}

const EMOTION_FACE_AD = {
  angry: 'furrowed brows, fierce angry glare, clenched jaw, tense facial muscles, intense rage expression',
  cold: 'icy aloof gaze, composed stoic expression, sharp confident eyes',
  calm: 'calm natural gaze, relaxed serene facial expression',
  shocked: 'wide shocked eyes, parted gasping lips, raised eyebrows, startled disbelief expression',
  shock: 'wide shocked eyes, parted gasping lips, raised eyebrows, startled disbelief expression',
  smug: 'confident sly smirk, one slightly raised eyebrow, sharp mocking gaze',
  smirk: 'confident sly smirk, one slightly raised eyebrow, sharp mocking gaze',
  sad: 'sorrowful moist eyes, quivering downturned lips, furrowed grieving brows, melancholic expression',
  cry: 'glistening tears streaming down cheeks, reddened eyes, trembling lips, raw emotional distress',
  fear: 'grimacing in fear and pain, tense furrowed brows, wide panicked eyes, wincing mouth, pale anxious face',
  whisper: 'focused intimate gaze, slightly parted lips, intense eyes',
  happy: 'warm genuine smile, bright smiling eyes, soft joyful expression'
};

const HIGH_INTENSITY_EMOTIONS = new Set(['angry', 'shocked', 'shock', 'fear', 'cry', 'sad', 'smug', 'smirk']);

function inferForgeEnvironmentBoost(promptText = '', isPortrait = false) {
  if (isPortrait) {
    return 'clean softly blurred cinematic background bokeh, volumetric rim lighting, sharp shallow depth of field';
  }
  const t = String(promptText || '').toLowerCase();
  if (/(?:rain|storm|umbrella|wet street|mưa)/i.test(t)) {
    return 'detailed rainy city environment, glistening wet pavement reflecting warm amber streetlights and neon signs, falling rain streaks, blurred distant cars and passersby, deep atmospheric perspective';
  }
  if (/(?:office|boardroom|conference|skyscraper|corporate|desk|văn phòng|công ty|phòng họp)/i.test(t)) {
    return 'detailed luxury glass-walled office interior, floor-to-ceiling windows overlooking city skyline and distant buildings, diagonal golden sunbeams with subtle dust motes, softly blurred background office staff and architectural lamps, deep cinematic depth';
  }
  if (/(?:cafe|coffee|restaurant|banquet|party|hotel|lobby|bar|hall|tiệc|nhà hàng|quán)/i.test(t)) {
    return 'rich lived-in venue interior, warm glowing pendant lamps and chandeliers, detailed tables and glassware, softly blurred background guests and waiters, natural window light depth, cinematic bokeh';
  }
  if (/(?:shrine|palace|temple|sword|cultivat|sect|ancient|fantasy|cổ trang|tông môn|kiếm)/i.test(t)) {
    return 'ornate ancient architectural courtyard with carved wooden pillars and curved roofs, warm glowing hanging lanterns, drifting incense mist, layered mountain and temple depth';
  }
  if (/(?:street|city|road|car|traffic|night|neon|alley|building|phố|đường|xe)/i.test(t)) {
    return 'rich detailed urban street environment, multi-story buildings and glowing shopfronts, warm streetlamps, distant blurred passing cars with headlight bokeh, out-of-focus pedestrians in background, atmospheric depth';
  }
  if (/(?:sun|sunlight|park|garden|tree|wind|rooftop|outdoor|sky|beach|nắng|gió|sân thượng|công viên)/i.test(t)) {
    return 'lush detailed outdoor environment, sunlit swaying trees with dappled golden light rays, distant city architecture and horizon depth, airy wind-swept cinematic atmosphere';
  }
  return 'rich lived-in cinematic architectural environment with foreground-midground-background depth, warm practical lamps, window light beams, atmospheric perspective, realistic background details and soft bokeh';
}

function buildForgePayload({
  prompt,
  settings,
  caps,
  visualProfile = null,
  style = 'drama',
  refImages = [],
  outfitLock = '',
  prevImageBase64 = null,
  continuityDenoise = 0.78,
  speakerPosition = 'auto',
  cameraType = '',
  emotion = '',
  isPortrait = false,
  baseSeed = null,
  shotIndex = 0,
  takeNumber = 1,
  tier = 1
}) {
  const profile = visualProfile || resolveVisualProfile({ settings });
  const useDmd2 = settings.forgeUseDmd2 !== false;
  // DMD2 chuẩn: weight 0.85, 6 steps, CFG 1.2 (tắt DMD2 = 18 steps DPM++ 2M Karras CFG 4.5 cho ảnh thật 35mm không nhựa!)
  const dmd2Tag = useDmd2 ? ' <lora:dmd2_sdxl_4step_lora:0.85>' : '';
  const realismLoraTag = (profile.preset === 'kdrama' && caps.realismLora)
    ? ` <lora:${caps.realismLora}:0.45>`
    : '';
  const loraTag = `${dmd2Tag}${realismLoraTag}`;

  // Neo số lượng nhân vật ngay token đầu tiên: ép solo sạch cho cảnh Cận cảnh phản ứng/ánh mắt để không bị cắt thân người thứ 2 thừa thãi vào rìa khung!
  const singleFocus = isSingleFocusCloseup({ isPortrait, cameraType });
  const effectiveRefs = singleFocus ? refImages.slice(0, 1) : refImages;
  const countAnchor = singleFocus || effectiveRefs.length <= 1
    ? 'solo, 1person, single character focus, single head, clean unobstructed framing, correct human anatomy'
    : '2people, two distinct characters with clear spatial separation, clean unobstructed silhouettes, correct human anatomy';

  const emoKey = String(emotion || '').toLowerCase().trim();
  const emoFaceTag = EMOTION_FACE_AD[emoKey] || '';
  const emotionBaseBoost = !isPortrait && emoFaceTag ? `, ${emoFaceTag}` : '';

  const cleanOutfit = cleanPositivePromptForSdxl(outfitLock);
  const outfitAnchor = cleanOutfit ? (/\bwearing\b/i.test(cleanOutfit) ? `, ${cleanOutfit}` : `, wearing ${cleanOutfit}`) : '';
  const cleanBody = cleanPositivePromptForSdxl(prompt);
  const cleanStyle = cleanPositivePromptForSdxl(profile.stylePrompt || settings.imageStyle || '');
  const depthBoost = inferForgeEnvironmentBoost(cleanBody, isPortrait);
  const isCombatShot = style === 'action' && !isPortrait && /(?:fight|punch|kick|dodge|strike|attack|chase|tackle|throw|block|combat|đánh|đấm|né|quật|đuổi)/i.test(cleanBody);
  const combatBoost = isCombatShot
    ? ', dynamic mid-motion combat pose, clear spatial separation between fighters, authentic weight transfer, kinetic body lean, tense physical confrontation'
    : '';
  const qualityPart = profile.qualityTags || 'masterpiece, best quality, ultra detailed, sharp focus, cinematic lighting';
  const fullPrompt = `${countAnchor}${outfitAnchor}, ${cleanBody}${emotionBaseBoost}${combatBoost}${cleanStyle ? `, ${cleanStyle}` : ''}, ${depthBoost}, ${qualityPart}${loraTag}`;
  const baseNeg =
    profile.negativePrompt ||
    'multiple heads, extra head, two heads, stacked bodies, split screen, collage, duplicate person, clone, fused bodies, extra limbs, extra arms, extra legs, mutated hands, polydactyly, 6 fingers, extra fingers, missing fingers, fused fingers, bad hands, long neck, asymmetrical eyes, cross-eyed, deformed face, uncanny valley, bad anatomy, lowres, worst quality, low quality, blurry, watermark, text, logo, signature, jpeg artifacts';
  const antiTangleNeg = singleFocus
    ? ', cropped headless body, severed limb, random arm entering frame, awkward hand holding, extra legs, second person foreground, tangled limbs, fused arms'
    : ', tangled limbs, fused arms, awkward hand holding, merged hands, cropped headless body, severed limb, extra legs';
  const negativePrompt = `${baseNeg}${antiTangleNeg}`;

  const useImg2Img = tier === 1 && Boolean(prevImageBase64);
  const enableHires =
    tier === 1 &&
    !useImg2Img &&
    settings.forgeHiresCloseup !== false &&
    isCloseupShot({ isPortrait, cameraType, speakerPosition, refCount: effectiveRefs.length, useDmd2 });

  const alwayson_scripts = {};

  if (tier <= 2 && settings.forgeEnableAdetailer !== false && caps.hasAdetailer) {
    const adSteps = useDmd2 ? 6 : 14;
    const adCfg = useDmd2 ? 1.2 : (profile.preset === 'donghua' ? 6.0 : profile.preset === 'anime' ? 5.5 : 4.8);
    const faceAdDenoise = HIGH_INTENSITY_EMOTIONS.has(emoKey) ? 0.38 : 0.32;
    const baseFacePrompt = profile.preset === 'anime'
      ? 'detailed anime face, symmetrical expressive eyes, clean linework, natural mouth'
      : profile.preset === 'donghua'
        ? 'exquisite Chinese 3D donghua CG face, flawless luminous porcelain skin, soft subsurface scattering, breathtakingly beautiful symmetrical jewel-like eyes, refined delicate features, silky fine hair strands'
        : 'authentic real human face, natural skin pores, subtle imperfections, candid 35mm film grain, realistic eyes, unretouched';
    const adSlots = [
      {
        ad_model: 'face_yolov8n.pt',
        ad_prompt: emoFaceTag ? `${baseFacePrompt}, ${emoFaceTag}` : baseFacePrompt,
        ad_negative_prompt: profile.preset === 'anime'
          ? 'blurry, asymmetrical eyes, cross-eyed, deformed face, double face, bad teeth, low quality'
          : profile.preset === 'donghua'
            ? 'ugly, rough skin pores, wrinkles, blemishes, gritty real photo, 2d flat anime, blurry, asymmetrical eyes, cross-eyed, deformed face, double face, bad teeth, low quality'
            : 'plastic skin, waxy face, airbrushed, smooth skin, 3d render, doll face, glossy, blurry, asymmetrical eyes, cross-eyed, deformed face, bad teeth',
        ad_confidence: 0.3,
        ad_dilate_erode: 4,
        ad_mask_blur: 4,
        ad_denoising_strength: faceAdDenoise,
        ad_inpaint_only_masked: true,
        ad_inpaint_only_masked_padding: 32,
        ad_use_steps: true,
        ad_steps: adSteps,
        ad_use_cfg_scale: true,
        ad_cfg_scale: adCfg
      }
    ];
    // Slot 2: tự sửa bàn tay 6 ngón / ngón tay dính bằng hand_yolov8n.pt trên các cảnh toàn/trung!
    if (tier === 1 && !isPortrait && settings.forgeEnableHandFix !== false) {
      adSlots.push({
        ad_model: 'hand_yolov8n.pt',
        ad_prompt: 'anatomically correct human hands, five natural fingers, clean hand pose',
        ad_negative_prompt: '6 fingers, extra fingers, missing fingers, fused fingers, mutated hands, deformed hands, extra hands, bad anatomy',
        ad_confidence: 0.32,
        ad_dilate_erode: 4,
        ad_mask_blur: 4,
        ad_denoising_strength: 0.32,
        ad_inpaint_only_masked: true,
        ad_inpaint_only_masked_padding: 32,
        ad_use_steps: true,
        ad_steps: adSteps,
        ad_use_cfg_scale: true,
        ad_cfg_scale: adCfg
      });
    }
    alwayson_scripts.ADetailer = {
      args: [true, false, ...adSlots]
    };
  }

  // PerturbedAttentionGuidance (PAG) tích hợp sẵn trên Forge: tăng độ nét tóc sợi, ánh mắt & trang phục 3D cho Guofeng4.2XL (0 tốn thêm peak VRAM!)
  if (tier === 1 && !useDmd2 && profile.preset === 'donghua' && caps.hasPag && settings.forgeEnablePag !== false) {
    alwayson_scripts['PerturbedAttentionGuidance Integrated'] = {
      args: [true, 2.5, 0.0, 0.0, 0.75]
    };
  }

  if (tier <= 2 && settings.forgeEnableIpAdapter !== false && effectiveRefs.length > 0 && caps.hasControlnet && caps.ipFaceModel && caps.ipFaceModule) {
    const rawWeight = Number(settings.forgeIpAdapterWeight);
    const weight = Number.isFinite(rawWeight) ? Math.min(0.95, Math.max(0.25, rawWeight)) : 0.65;
    const useDual = tier === 1 && !singleFocus && settings.forgeDualIpAdapter !== false && effectiveRefs.length >= 2;
    const baseUnit = {
      enabled: true,
      module: caps.ipFaceModule,
      model: caps.ipFaceModel,
      processor_res: 512,
      resize_mode: 'Crop and Resize',
      control_mode: 'Balanced',
      hr_option: 'Low res only', // Giảm gần 1/2 VRAM đỉnh khi bật Hires.Fix trên RTX 3050 4GB!
      pixel_perfect: true,
      guidance_start: 0.0,
      guidance_end: 0.85
    };

    if (useDual) {
      // Cảnh đôi 2 nhân vật: chia vùng trái/phải mượt theo speakerPosition để khóa đúng cả 2 khuôn mặt!
      const pos = String(speakerPosition || 'auto').toLowerCase();
      const firstSide = pos === 'right' ? 'right' : 'left';
      const secondSide = firstSide === 'left' ? 'right' : 'left';
      const dualWeight = Number(Math.min(weight, 0.68).toFixed(2));
      alwayson_scripts.controlnet = {
        args: [
          {
            ...baseUnit,
            image: effectiveRefs[0].dataBase64,
            mask_image: buildSplitMaskPngBase64(firstSide),
            weight: dualWeight
          },
          {
            ...baseUnit,
            image: effectiveRefs[1].dataBase64,
            mask_image: buildSplitMaskPngBase64(secondSide),
            weight: dualWeight
          }
        ]
      };
    } else {
      alwayson_scripts.controlnet = {
        args: [
          {
            ...baseUnit,
            image: effectiveRefs[0].dataBase64,
            weight
          }
        ]
      };
    }
  }

  // 768x1216 là bucket chuẩn SDXL (~9:14) trị triệt để lỗi "xếp chồng 2-3 đầu theo chiều dọc" của 768x1344!
  const width = tier === 1 ? 768 : 704;
  const height = tier === 1 ? 1216 : 1152;
  const qualityCfg = Number(profile.cfgScale) || (profile.preset === 'donghua' ? 6.5 : profile.preset === 'anime' ? 6.0 : 4.5);
  const qualitySteps = Number(profile.steps) || (profile.preset === 'donghua' ? 20 : 18);
  const qualitySampler = profile.sampler || 'DPM++ 2M';
  const payload = {
    prompt: fullPrompt,
    negative_prompt: negativePrompt,
    width,
    height,
    steps: useDmd2 ? 6 : qualitySteps,
    cfg_scale: useDmd2 ? 1.2 : qualityCfg,
    sampler_name: useDmd2 ? 'LCM' : qualitySampler,
    scheduler: useDmd2 ? 'Exponential' : 'Karras',
    batch_size: 1,
    n_iter: 1,
    save_images: false,
    send_images: true,
    alwayson_scripts
  };

  if (useImg2Img) {
    payload.init_images = [prevImageBase64];
    payload.denoising_strength = continuityDenoise;
    payload.resize_mode = 1; // Crop and Resize
  }

  if (settings.forgeSeedLock !== false && Number.isInteger(baseSeed) && baseSeed > 0) {
    // Khóa gốc ánh sáng/bối cảnh toàn phim bằng baseSeed + subseed_strength nhẹ để mỗi góc quay vẫn biến hóa tự nhiên
    payload.seed = baseSeed;
    payload.subseed = baseSeed + (shotIndex + 1) * 97 + Math.max(0, (takeNumber || 1) - 1) * 997;
    payload.subseed_strength = isPortrait ? 0.12 : 0.18;
  }

  if (enableHires) {
    payload.enable_hr = true;
    payload.hr_scale = 1.25; // 768x1216 -> 960x1520 nét căng với 4x-UltraSharp mà vẫn an toàn 4GB VRAM
    payload.hr_upscaler = caps.bestUpscaler || 'Latent';
    payload.hr_second_pass_steps = useDmd2 ? 4 : 10;
    payload.denoising_strength = useDmd2 ? 0.30 : 0.38;
    payload.hr_cfg = useDmd2 ? 1.2 : qualityCfg;
  }

  const desiredCheckpoint = profile.preset === 'custom'
    ? (settings.forgeCheckpoint || profile.checkpoint)
    : (profile.checkpoint || settings.forgeCheckpoint);
  const targetCkpt = resolveForgeCheckpoint(desiredCheckpoint, caps);
  const overrideSettings = {};
  if (targetCkpt) {
    overrideSettings.sd_model_checkpoint = targetCkpt;
  }
  if (Number.isInteger(profile.clipSkip)) {
    overrideSettings.CLIP_stop_at_last_layers = profile.clipSkip;
  }
  if (Object.keys(overrideSettings).length > 0) {
    payload.override_settings = overrideSettings;
    payload.override_settings_restore_afterwards = false;
  }

  return { endpoint: useImg2Img ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img', payload };
}

async function forgeGenerateImage(args) {
  // Tuần tự hóa mọi request sang RTX 3050 4GB để 2 tác vụ không bao giờ đụng VRAM gây OOM
  return enqueueForgeJob(async () => {
    const {
      prompt,
      outputPath,
      settings,
      visualProfile = null,
      style = 'drama',
      refImages = [],
      outfitLock = '',
      prevImagePath = null,
      prevShot = null,
      currShot = null,
      speakerPosition = 'auto',
      cameraType = '',
      emotion = '',
      isPortrait = false,
      baseSeed = null,
      shotIndex = 0,
      takeNumber = 1
    } = args;
    const baseUrl = (settings.forgeUrl || 'http://127.0.0.1:7862').replace(/\/+$/, '');

    // Chờ nhẹ nếu Forge đang khởi động song song khi vừa mở 2 cửa sổ CMD
    let caps = null;
    for (let bootTry = 1; bootTry <= 3; bootTry++) {
      try {
        const ping = await fetch(`${baseUrl}/sdapi/v1/options`, { signal: AbortSignal.timeout(4000) });
        if (ping.ok) {
          caps = await getForgeCapabilities(baseUrl);
          break;
        }
      } catch {
        if (bootTry < 3) await sleep(3000);
      }
    }
    if (!caps) {
      throw new Error(`Không kết nối được SD WebUI Forge tại ${baseUrl}. Hãy chạy D:\\Forge\\Start-Forge-Drama.bat và chờ hiện "Running on local URL: http://127.0.0.1:7862"!`);
    }

    const isCloseup = isCloseupShot({ isPortrait, cameraType, speakerPosition, refCount: refImages.length });
    const continuity = (!isPortrait && prevImagePath)
      ? shouldUseShotContinuity({ prevShot, currShot, prevImagePath, isCloseup, settings })
      : { use: false };
    let prevImageBase64 = null;
    if (continuity.use) {
      try {
        const buf = fs.readFileSync(prevImagePath);
        if (buf.length > 1024 && buf.length <= 8 * 1024 * 1024) {
          prevImageBase64 = buf.toString('base64');
        }
      } catch { /* ignore */ }
    }

    // 3 tầng hạ tải tự động chống OOM/lỗi extension: Tier 1 (Full VIP / Img2Img / Hires) -> Tier 2 (Safe 720p txt2img Single IP + ADetailer) -> Tier 3 (Clean 720p txt2img)
    let lastErr = null;
    for (let tier = 1; tier <= 3; tier++) {
      const { endpoint, payload } = buildForgePayload({
        prompt,
        settings,
        caps,
        visualProfile,
        style,
        refImages,
        outfitLock,
        prevImageBase64: tier === 1 ? prevImageBase64 : null,
        continuityDenoise: continuity.denoisingStrength || 0.68,
        speakerPosition,
        cameraType,
        emotion,
        isPortrait,
        baseSeed,
        shotIndex,
        takeNumber,
        tier
      });
      try {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          signal: AbortSignal.timeout(240000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(`Forge Local HTTP ${res.status}: ${data?.detail || data?.errors || 'Lỗi render'}`);
        }
        const b64 = data?.images?.[0];
        if (!b64) {
          throw new Error('Forge Local không trả về ảnh.');
        }
        fs.writeFileSync(outputPath, Buffer.from(normalizeBase64(b64), 'base64'));
        if (payload.override_settings?.sd_model_checkpoint) {
          caps.currentCheckpoint = payload.override_settings.sd_model_checkpoint;
        }
        return outputPath;
      } catch (err) {
        lastErr = err;
        const msg = String(err.message || '');
        if (/ECONNREFUSED|fetch failed/i.test(msg)) {
          throw new Error(`Mất kết nối SD WebUI Forge tại ${baseUrl}. Hãy kiểm tra cửa sổ CMD Start-Forge-Drama.bat!`);
        }
        console.warn(`[media] Forge Tier ${tier}/3 (${endpoint}) lỗi (${msg}), tự động hạ tải an toàn...`);
        if (tier < 3) await sleep(1200);
      }
    }
    throw lastErr;
  });
}

export async function renderForgeTestImage(overrideSettings = {}) {
  const startedAt = Date.now();
  const profile = resolveVisualProfile({
    idea: overrideSettings.testIdea || '',
    settings: overrideSettings
  });
  const baseUrl = (overrideSettings.forgeUrl || 'http://127.0.0.1:7862').replace(/\/+$/, '');
  const caps = await getForgeCapabilities(baseUrl, { force: true });
  const testPrompt = profile.preset === 'anime'
    ? 'medium close-up of a sharp-eyed young swordsman holding a coffee cup by a rainy cafe window, expressive face, five natural fingers visible on cup, warm rim light'
    : profile.preset === 'donghua'
      ? 'medium close-up of a breathtakingly gorgeous Chinese 3D donghua immortal maiden in flowing white and crimson embroidered silk robes with ornate golden hairpins, standing on a misty palace balcony with glowing lanterns, luminous porcelain skin, expressive jewel-like phoenix eyes, fine silky hair blowing gently'
      : 'medium close-up of a charismatic Korean CEO woman in tailored black blazer holding a coffee cup by a rainy luxury office window, natural hands visible, dramatic soft cinema lighting';
  const tmpFile = path.join(DATA_DIR, `_forge_test_${Date.now()}.png`);
  try {
    await forgeGenerateImage({
      prompt: testPrompt,
      outputPath: tmpFile,
      settings: overrideSettings,
      visualProfile: profile,
      refImages: [],
      cameraType: 'medium close-up',
      emotion: 'cold',
      isPortrait: false,
      baseSeed: 20261221,
      shotIndex: 0,
      takeNumber: 1
    });
    const b64 = fs.readFileSync(tmpFile).toString('base64');
    const useDmd2 = overrideSettings.forgeUseDmd2 !== false;
    return {
      ok: true,
      imageDataUrl: `data:image/png;base64,${b64}`,
      elapsedMs: Date.now() - startedAt,
      profileLabel: profile.label,
      steps: useDmd2 ? 6 : (Number(profile.steps) || 18),
      cfg: useDmd2 ? 1.2 : (Number(profile.cfgScale) || 4.5),
      upscaler: caps.bestUpscaler || 'Latent',
      hasHandFix: Boolean(caps.hasAdetailer && overrideSettings.forgeEnableHandFix !== false)
    };
  } finally {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

async function probeImageQuality(imgPath) {
  try {
    if (!fs.existsSync(imgPath)) return { ok: false, reason: 'missing_file' };
    const size = fs.statSync(imgPath).size;
    if (size < 12 * 1024) return { ok: false, reason: `file_too_small(${size}B)` };
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', imgPath, '-vf', 'signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'],
      { timeout: 6000 }
    );
    const out = String(stdout || '');
    const yAvg = Number((out.match(/YAVG=([\d.]+)/) || [])[1] ?? -1);
    const yMin = Number((out.match(/YMIN=([\d.]+)/) || [])[1] ?? -1);
    const yMax = Number((out.match(/YMAX=([\d.]+)/) || [])[1] ?? -1);
    if (yAvg >= 0 && (yAvg < 12 || yAvg > 246)) {
      return { ok: false, reason: `extreme_exposure(YAVG=${yAvg.toFixed(1)})` };
    }
    if (yMin >= 0 && yMax >= 0 && (yMax - yMin) < 30) {
      return { ok: false, reason: `flat_image(range=${(yMax - yMin).toFixed(0)})` };
    }
    return { ok: true, yAvg };
  } catch {
    return { ok: true };
  }
}

async function evaluateRenderedShotImage({ imgPath, settings, visualProfile, cameraType = '', expectedFaces = 1 }) {
  if (settings.forgeAutoQualityCheck === false) return { ok: true };
  const q = await probeImageQuality(imgPath);
  if (!q.ok) return q;

  // Nếu Colab Worker đang online & là phim người thật/3D (không phải anime 2D), kiểm tra nhanh số khuôn mặt trước khi tốn ~45s GPU!
  const isAnime = String(visualProfile?.preset || '').toLowerCase() === 'anime';
  const workerUrl = String(settings.motionServerUrl || '').trim();
  if (!isAnime && workerUrl) {
    const face = await analyzeFaceWithWorker(workerUrl, imgPath);
    if (face) {
      const isClose = /close|portrait|cận/i.test(String(cameraType || ''));
      if (isClose && face.count === 0) {
        return { ok: false, reason: 'closeup_missing_face(count=0)' };
      }
      if (expectedFaces <= 1 && face.count >= 3) {
        return { ok: false, reason: `extra_heads_detected(expected=1,found=${face.count})` };
      }
      if (expectedFaces >= 2 && face.count >= expectedFaces + 2) {
        return { ok: false, reason: `extra_heads_detected(expected=${expectedFaces},found=${face.count})` };
      }
    }
  }
  return { ok: true };
}

async function generateImage(args) {
  if (args.settings.imageProvider === 'forge') return forgeGenerateImage(args);
  if (args.settings.imageProvider === 'aistudio') return aiStudioGenerateImage(args);
  return falGenerateImage(args);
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

export async function generateCharacterPortrait({ character, characterIndex = 0, projectDir, mode, settings, visualProfile = null, baseSeed = null }) {
  const filename = `char_${character.id}.png`;
  const outputPath = path.join(projectDir, filename);

  if (mode === 'api') {
    if (settings.imageProvider === 'fal' && !settings.falApiKey) {
      throw new Error('Chưa nhập fal.ai API key. Hãy nhập key hoặc đổi "Nguồn tạo ảnh" sang "AI Studio qua Tampermonkey" trong mục Cài đặt.');
    }
    const outfitNote = character.outfit ? `, wearing ${character.outfit}` : '';
    const prompt = `Portrait of ${character.appearance}${outfitNote}, sharp face focus, vertical framing, no text`;
    await generateImage({
      prompt,
      outputPath,
      settings,
      visualProfile,
      outfitLock: character.outfit || '',
      isPortrait: true,
      cameraType: 'close-up portrait',
      baseSeed,
      shotIndex: characterIndex
    });
    return filename;
  }

  await generateCharacterCard({ character, projectDir, filename });
  return filename;
}

export async function generateShotMedia({
  shot,
  prevShot = null,
  prevImagePath = null,
  shotIndex,
  totalShots,
  style = 'drama',
  styleLabel,
  projectDir,
  mode,
  settings,
  visualProfile = null,
  referencePaths = [],
  baseSeed = null,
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
    const singleClose = isSingleFocusCloseup({ isPortrait: false, cameraType: shot.cameraType || '' });
    const rawLooks = Array.isArray(shot.characterLooks) ? shot.characterLooks : [];
    const rawOutfits = Array.isArray(shot.characterOutfits) ? shot.characterOutfits.filter(Boolean) : [];
    const rawRefPaths = Array.isArray(referencePaths) ? referencePaths : [];

    // Với cảnh Cận cảnh phản ứng / ánh mắt: chỉ giữ đúng 1 nhân vật tiêu điểm (tránh nhồi trang phục/IP-Adapter người thứ 2 làm thừa tay/chân cụt ở rìa khung)
    let effectiveLooks = rawLooks;
    let effectiveOutfits = rawOutfits;
    let effectiveRefPaths = rawRefPaths;
    if (singleClose && rawLooks.length > 1) {
      const spName = String(shot.speakerName || '').trim().toLowerCase();
      const matchedLookIdx = spName ? rawLooks.findIndex((s) => String(s || '').toLowerCase().startsWith(`${spName}:`)) : -1;
      const focusIdx = matchedLookIdx >= 0 ? matchedLookIdx : 0;
      effectiveLooks = [rawLooks[focusIdx]];
      const matchedOutfit = spName ? rawOutfits.find((s) => String(s || '').toLowerCase().startsWith(spName)) : null;
      effectiveOutfits = matchedOutfit ? [matchedOutfit] : rawOutfits.slice(0, 1);
      effectiveRefPaths = rawRefPaths[focusIdx] ? [rawRefPaths[focusIdx]] : rawRefPaths.slice(0, 1);
    }

    const charLook = effectiveLooks.join('; ');
    const outfitLock = effectiveOutfits.join('; ');
    const imgPrompt = charLook ? `${shot.visualPrompt}. Characters: ${charLook}` : shot.visualPrompt;
    // AI Studio RPC trả HTTP 403 nếu đính kèm ảnh base64 inline.
    // Riêng Forge Local hỗ trợ IP-Adapter Plus Face: nạp sẵn char_*.png để khóa 100% đúng 1 mặt nhân vật!
    const refImages = settings.imageProvider === 'forge'
      ? loadRefImages(projectDir, effectiveRefPaths)
      : [];
    const prevFull = prevImagePath ? path.join(projectDir, prevImagePath) : null;
    await generateImage({
      prompt: imgPrompt,
      outputPath: imgPath,
      settings,
      visualProfile,
      style,
      refImages,
      outfitLock,
      prevImagePath: prevFull,
      prevShot,
      currShot: shot,
      speakerPosition: shot.speakerPosition || 'auto',
      cameraType: shot.cameraType || '',
      emotion: shot.emotion || '',
      isPortrait: false,
      baseSeed,
      shotIndex,
      takeNumber: shot.takeNumber || 1
    });

    // Auto Quality & Face-Check trước khi gửi sang Colab GPU: nếu ảnh lỗi exposure/sót mặt cận/thừa đầu -> tự vẽ lại 1 lần với seed mới!
    if (settings.imageProvider === 'forge' && settings.forgeAutoQualityCheck !== false) {
      const expectedFaces = singleClose
        ? 1
        : Math.max(1, Array.isArray(shot.characterIds) ? shot.characterIds.length : refImages.length || 1);
      const qc = await evaluateRenderedShotImage({
        imgPath,
        settings,
        visualProfile,
        cameraType: shot.cameraType || '',
        expectedFaces
      });
      if (!qc.ok) {
        console.warn(`[media] Auto Quality/Face-Check phát hiện lỗi ở cảnh ${shotIndex + 1} (${qc.reason}) -> tự động vẽ lại 1 lần với seed mới...`);
        await generateImage({
          prompt: imgPrompt,
          outputPath: imgPath,
          settings,
          visualProfile,
          style,
          refImages,
          outfitLock,
          prevImagePath: null, // Vẽ lại sạch bằng txt2img khi cảnh cũ bị lỗi
          prevShot: null,
          currShot: shot,
          speakerPosition: shot.speakerPosition || 'auto',
          cameraType: shot.cameraType || '',
          emotion: shot.emotion || '',
          isPortrait: false,
          baseSeed: Number.isInteger(baseSeed) ? baseSeed + 7919 : null,
          shotIndex,
          takeNumber: (shot.takeNumber || 1) + 1
        });
      }
    }
    let motionApplied = false;
    let motionModeUsed = null;
    let motionError = null;
    if (settings.imageProvider !== 'fal') {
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
          const refFrameFull = prevShot?.clipPath && fs.existsSync(path.join(projectDir, prevShot.clipPath))
            ? path.join(projectDir, prevShot.clipPath)
            : (prevFull && fs.existsSync(prevFull) ? prevFull : null);
          const animRes = await animateShotWithWorker({
            serverUrl: settings.motionServerUrl,
            motionMode: settings.motionMode || 'auto',
            motionQuality: settings.motionQuality || 'balanced',
            style,
            visualPreset: visualProfile?.preset || settings.stylePreset || '',
            prevEmotion: prevShot?.emotion || '',
            sameSpeaker: Boolean(prevShot?.speakerName && shot?.speakerName && prevShot.speakerName === shot.speakerName),
            shot,
            imagePath: imgPath,
            refFramePath: refFrameFull,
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
          try { if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath); } catch { /* ignore */ }
          motionApplied = true;
          motionModeUsed = animRes?.modeUsed || 'both';
        } catch (err) {
          try { if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath); } catch { /* ignore */ }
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

export { clipExists, isSingleFocusCloseup, buildForgePayload };
function clipExists(projectDir, relName) {
  return Boolean(relName && fs.existsSync(path.join(projectDir, relName)));
}
