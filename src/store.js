import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const STORAGE_DIR = path.join(ROOT_DIR, 'storage');
export const CACHE_DIR = path.join(ROOT_DIR, '.cache');
export const FONTS_DIR = path.join(ROOT_DIR, 'fonts');
export const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
export const BGM_DIR = path.join(ASSETS_DIR, 'bgm');
export const SFX_DIR = path.join(ASSETS_DIR, 'sfx');
export const CAST_DIR = path.join(ASSETS_DIR, 'cast');

const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const CAST_LIBRARY_FILE = path.join(DATA_DIR, 'cast_library.json');

for (const dir of [DATA_DIR, STORAGE_DIR, CACHE_DIR, FONTS_DIR, ASSETS_DIR, BGM_DIR, SFX_DIR, CAST_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const SUPPORTED_VIDEO_MODELS = [
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-4-neon'
];

export const STYLE_PRESETS = {
  donghua: 'exquisite Chinese 3D donghua CG render, Guofeng 3D animation movie quality, Unreal Engine 5 cinematic rendering, breathtakingly handsome and gorgeous stylized East Asian character design, flawless luminous porcelain skin with soft subsurface scattering, expressive phoenix-shaped jewel-like eyes, ultra-fine flowing silky hair strands, ethereal cinematic volumetric rim lighting, shallow depth of field',
  kdrama: 'photorealistic cinematic live-action K-drama film still, 35mm lens, natural realistic skin texture, sharp focus, dramatic soft studio lighting, shallow depth of field, vertical 9:16, consistent actor face, no 3D render, no cartoon, no text, no watermark',
  anime: 'high-budget cinematic anime film still, Makoto Shinkai and Ufotable quality, sharp linework, rich dramatic lighting, expressive detailed eyes, consistent character design, vertical 9:16 composition, no chibi, no text, no watermark'
};

export function resolveVisualProfile({ idea = '', style = 'drama', visualPreset = '', settings = {} } = {}) {
  const explicitPreset = ['donghua', 'kdrama', 'anime', 'custom'].includes(String(visualPreset || '').toLowerCase())
    ? String(visualPreset).toLowerCase()
    : '';
  const autoEnabled = !explicitPreset && settings.forgeAutoStyleFromIdea === true;
  const text = String(idea || '').toLowerCase();
  let preset = explicitPreset || settings.stylePreset || 'donghua';
  let source = explicitPreset ? 'project' : 'preset';

  if (autoEnabled && text.trim()) {
    if (/(?:anime|hoạt hình\s*2d|hoạt hình nhật|manga|manhwa|isekai|waifu|shonen|shoujo|ghibli|ufotable|2d\s*anime|kiểu\s*nhật|vẽ\s*2d)/i.test(text)) {
      preset = 'anime';
      source = 'idea';
    } else if (/(?:donghua|hoạt hình\s*3d|3d\s*trung\s*quốc|tu tiên|tiên hiệp|huyền huyễn|kiếm hiệp\s*3d|tông môn|đấu khí|linh khí|đấu la|phàm nhân|tiên giới|cổ trang\s*3d|3d\s*cg)/i.test(text)) {
      preset = 'donghua';
      source = 'idea';
    } else if (/(?:người thật|live[\s-]?action|k[\s-]?drama|điện ảnh người thật|realistic\s*photo)/i.test(text)) {
      preset = 'kdrama';
      source = 'idea';
    }
  }

  if (preset === 'anime') {
    return {
      preset: 'anime',
      source,
      label: 'Anime 2D (WAI-Illustrious)',
      checkpoint: 'WAI-Nsfw-Illustrious-17.safetensors',
      clipSkip: 2,
      sampler: 'DPM++ 2M',
      cfgScale: 6.0,
      steps: 18,
      stylePrompt: 'high-budget cinematic anime film still, Makoto Shinkai and Ufotable quality, sharp linework, rich dramatic lighting, expressive detailed eyes, consistent character design, vertical composition',
      qualityTags: 'masterpiece, best quality, newest, absurdres, highres, rich cinematic anime lighting, expressive detailed eyes',
      negativePrompt: 'multiple heads, extra head, two heads, stacked bodies, split screen, collage, duplicate person, clone, fused bodies, extra limbs, extra arms, extra legs, mutated hands, polydactyly, 6 fingers, extra fingers, missing fingers, fused fingers, bad hands, long neck, asymmetrical eyes, cross-eyed, deformed face, bad anatomy, lowres, worst quality, bad quality, blurry, sketch, monochrome, greyscale, watermark, text, logo, signature, chibi, jpeg artifacts, 3d, realistic photo'
    };
  }

  if (preset === 'donghua') {
    return {
      preset: 'donghua',
      source,
      label: '3D Trung Quốc (Guofeng4.2XL)',
      checkpoint: 'Guofeng4.2XL.safetensors',
      clipSkip: 1,
      sampler: 'DPM++ 2M SDE',
      cfgScale: 6.5,
      steps: 20,
      stylePrompt: 'exquisite Chinese 3D donghua CG render, Guofeng 3D animation movie quality, Unreal Engine 5 cinematic rendering, breathtakingly handsome and gorgeous stylized East Asian character design, flawless luminous porcelain skin with soft subsurface scattering, expressive phoenix-shaped jewel-like eyes, ultra-fine flowing silky hair strands, ethereal cinematic volumetric rim lighting, refined luxury clothing textures, shallow depth of field',
      qualityTags: 'masterpiece, best quality, absurdres, ultra detailed 3D CG character render, Octane render, Unreal Engine 5, gorgeous face, cinematic volumetric lighting, crystal clear focus',
      negativePrompt: 'ugly, unattractive, rough skin pores, wrinkles, acne, blemishes, gritty candid photo, raw photography, documentary photo, Western facial features, 2d flat cartoon, chibi, Pixar, Disney, plastic doll, multiple heads, extra head, two heads, stacked bodies, split screen, collage, duplicate person, clone, fused bodies, extra limbs, extra arms, extra legs, mutated hands, polydactyly, 6 fingers, extra fingers, missing fingers, fused fingers, bad hands, long neck, asymmetrical eyes, cross-eyed, deformed face, uncanny valley, bad anatomy, lowres, worst quality, low quality, blurry, watermark, text, logo, signature, jpeg artifacts'
    };
  }

  if (preset === 'custom') {
    return {
      preset: 'custom',
      source: 'preset',
      label: `Tùy chỉnh (${settings.forgeCheckpoint || 'Forge'})`,
      checkpoint: settings.forgeCheckpoint || 'Guofeng4.2XL.safetensors',
      clipSkip: 1,
      sampler: 'DPM++ 2M',
      cfgScale: 5.5,
      steps: 18,
      stylePrompt: settings.imageStyle || STYLE_PRESETS.donghua,
      qualityTags: 'masterpiece, best quality, ultra detailed, sharp focus, cinematic lighting',
      negativePrompt: 'multiple heads, extra head, two heads, stacked bodies, split screen, collage, duplicate person, clone, fused bodies, extra limbs, extra arms, extra legs, mutated hands, polydactyly, 6 fingers, extra fingers, missing fingers, fused fingers, bad hands, long neck, asymmetrical eyes, deformed face, bad anatomy, lowres, worst quality, low quality, blurry, watermark, text, logo, signature, jpeg artifacts'
    };
  }

  // Người thật K-Drama (RealVisXL) — TUYỆT ĐỐI KHÔNG dùng tag booru/anime (masterpiece, best quality) vì làm RealVisXL bị bóng nhựa/3D!
  return {
    preset: 'kdrama',
    source,
    label: 'Người thật K-Drama (RealVisXL)',
    checkpoint: 'RealVisXL_V5.0_fp16.safetensors',
    clipSkip: 1,
    sampler: 'DPM++ 2M',
    cfgScale: 4.5,
    steps: 18,
    stylePrompt: 'candid live-action Asian cinema still, shot on 35mm ARRI Alexa lens, natural imperfect skin texture with real pores, gritty authentic street and indoor lighting, natural film grain, subtle shadows, unretouched real human face',
    qualityTags: 'raw unedited photograph, natural Kodak film grain, realistic lighting falloff, candid documentary realism, authentic real-world textures',
    negativePrompt: 'plastic skin, airbrushed skin, smooth skin, waxy face, glossy skin, beauty filter, overly retouched, 3d render, cgi, unreal engine, digital art, painting, illustration, anime, cartoon, doll face, mannequin, uncanny valley, multiple heads, extra head, two heads, stacked bodies, split screen, collage, duplicate person, clone, fused bodies, extra limbs, extra arms, extra legs, mutated hands, polydactyly, 6 fingers, extra fingers, missing fingers, fused fingers, bad hands, long neck, asymmetrical eyes, cross-eyed, deformed face, bad anatomy, lowres, blurry, watermark, text, logo, signature'
  };
}

export const DEFAULT_SETTINGS = {
  mode: 'mock', // 'mock' | 'api' | 'comfyui'
  llmProvider: 'gemini', // 'gemini' | 'openrouter' | 'aistudio'
  geminiApiKey: '',
  geminiModel: 'gemini-4-hydrogen',
  aistudioModel: 'gemini-4-hydrogen',
  imageProvider: 'aistudio', // 'fal' | 'aistudio' | 'forge'
  aistudioImageModel: 'gemini-nano-banana-3',
  forgeUrl: 'http://127.0.0.1:7862',
  forgeCheckpoint: 'Guofeng4.2XL.safetensors',
  forgeUseDmd2: false,
  forgeEnablePag: true,
  forgeEnableAdetailer: true,
  forgeEnableIpAdapter: true,
  forgeDualIpAdapter: true,
  forgeHiresCloseup: true,
  forgeSeedLock: true,
  forgeAutoStyleFromIdea: false,
  forgeShotContinuity: false,
  forgeEnableHandFix: true,
  forgeAutoQualityCheck: true,
  forgeIpAdapterWeight: 0.65,
  stylePreset: 'donghua', // 'donghua' | 'kdrama' | 'anime' | 'custom'
  imageStyle: STYLE_PRESETS.donghua,
  openrouterApiKey: '',
  openrouterModel: 'deepseek/deepseek-chat',
  falApiKey: '',
  falImageModel: 'fal-ai/flux/schnell',
  falVideoModel: 'fal-ai/kling-video/v2.1/standard/image-to-video',
  comfyuiUrl: 'http://127.0.0.1:8188',
  motionServerUrl: '',
  motionMode: 'auto', // 'auto' | 'both' | 'i2v' | 'lipsync'
  motionQuality: 'balanced', // 'fast' | 'balanced' | 'high'
  reviewScriptFirst: false,
  reviewBeforeMotion: false,
  defaultDuration: 20,
  defaultStyle: 'drama',
  defaultDialogueLang: 'vi',
  subtitleBurnIn: true,
  ttsEnabled: true,
  xfadeEnabled: true,
  bgmVolume: 0.22,
  sfxEnabled: true
};

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      // Tự loại dấu phẩy thừa nếu người dùng sửa tay settings.json
      const cleaned = raw.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(cleaned);
    }
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  throw lastErr;
}

function normalizeModelChoice(model) {
  return SUPPORTED_VIDEO_MODELS.includes(model) ? model : 'gemini-4-hydrogen';
}

function maskKey(k) {
  if (!k || k.length < 8) return '****';
  return `${k.slice(0, 4)}...${k.slice(-4)}`;
}

export function getSettings() {
  const merged = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
  merged.geminiModel = normalizeModelChoice(merged.geminiModel);
  merged.aistudioModel = normalizeModelChoice(merged.aistudioModel);
  return merged;
}

export function getPublicSettings() {
  const s = getSettings();
  return {
    ...s,
    geminiApiKeySet: Boolean(s.geminiApiKey),
    openrouterApiKeySet: Boolean(s.openrouterApiKey),
    falApiKeySet: Boolean(s.falApiKey),
    geminiApiKey: s.geminiApiKey ? maskKey(s.geminiApiKey) : '',
    openrouterApiKey: s.openrouterApiKey ? maskKey(s.openrouterApiKey) : '',
    falApiKey: s.falApiKey ? maskKey(s.falApiKey) : ''
  };
}

export function saveSettings(patch) {
  const current = getSettings();
  const next = { ...current };
  for (const [key, val] of Object.entries(patch || {})) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    if (
      (key === 'geminiApiKey' || key === 'openrouterApiKey' || key === 'falApiKey') &&
      typeof val === 'string' &&
      val.includes('...')
    ) {
      continue;
    }
    if (key === 'geminiModel' || key === 'aistudioModel') {
      next[key] = normalizeModelChoice(val);
      continue;
    }
    next[key] = val;
  }
  writeJson(SETTINGS_FILE, next);
  return getPublicSettings();
}

export function listProjects() {
  const items = readJson(PROJECTS_FILE, []);
  return items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export function getProject(id) {
  return listProjects().find((p) => p.id === id) || null;
}

export function saveProject(project) {
  const items = readJson(PROJECTS_FILE, []);
  const now = new Date().toISOString();
  const idx = items.findIndex((p) => p.id === project.id);
  const record = { ...project, updatedAt: now, createdAt: project.createdAt || now };
  if (idx >= 0) {
    items[idx] = record;
  } else {
    items.unshift(record);
  }
  writeJson(PROJECTS_FILE, items);
  return record;
}

export function deleteProject(id) {
  const items = readJson(PROJECTS_FILE, []);
  const filtered = items.filter((p) => p.id !== id);
  if (filtered.length === items.length) return false;
  writeJson(PROJECTS_FILE, filtered);
  const dir = path.join(STORAGE_DIR, id);
  try {
    if (fs.existsSync(dir)) {
      // Windows hay giữ khóa file (video đang phát/ffmpeg) -> thử lại vài lần, lỗi thì bỏ qua
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  } catch (e) {
    console.warn('[store] Không xóa hết thư mục phim (file đang bị khóa):', e.message);
  }
  return true;
}

export function getProjectDir(id) {
  const dir = path.join(STORAGE_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function listCastLibrary() {
  const items = readJson(CAST_LIBRARY_FILE, []);
  return items
    .filter((it) => it && it.fileName && fs.existsSync(path.join(CAST_DIR, it.fileName)))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function addCastLibraryEntry({ name, gender = 'female', styleTag = '3D Trung Quốc', fileName }) {
  const items = readJson(CAST_LIBRARY_FILE, []);
  const entry = {
    id: crypto.randomUUID(),
    name: String(name || 'Nhân vật mẫu').trim().slice(0, 48),
    gender: gender === 'male' ? 'male' : 'female',
    styleTag: String(styleTag || '3D Trung Quốc').trim().slice(0, 32),
    fileName,
    createdAt: new Date().toISOString()
  };
  items.unshift(entry);
  writeJson(CAST_LIBRARY_FILE, items);
  return entry;
}

export function deleteCastLibraryEntry(id) {
  const items = readJson(CAST_LIBRARY_FILE, []);
  const target = items.find((it) => it.id === id);
  if (!target) return false;
  const filtered = items.filter((it) => it.id !== id);
  writeJson(CAST_LIBRARY_FILE, filtered);
  try {
    const fp = path.join(CAST_DIR, target.fileName);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch { /* ignore */ }
  return true;
}
