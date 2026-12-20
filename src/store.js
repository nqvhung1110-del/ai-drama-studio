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

const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

for (const dir of [DATA_DIR, STORAGE_DIR, CACHE_DIR, FONTS_DIR, ASSETS_DIR, BGM_DIR, SFX_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const SUPPORTED_VIDEO_MODELS = [
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-4-neon'
];

export const STYLE_PRESETS = {
  donghua: 'high-end Chinese 3D donghua CG render, Unreal Engine 5 quality, ultra realistic skin texture and fine hair strands, sharp handsome facial features, consistent semi-realistic proportions, luxury cinematic volumetric lighting, shallow depth of field, vertical 9:16 film frame, no cartoon, no Pixar style, no text, no watermark',
  kdrama: 'photorealistic cinematic live-action K-drama film still, 35mm lens, natural realistic skin texture, sharp focus, dramatic soft studio lighting, shallow depth of field, vertical 9:16, consistent actor face, no 3D render, no cartoon, no text, no watermark',
  anime: 'high-budget cinematic anime film still, Makoto Shinkai and Ufotable quality, sharp linework, rich dramatic lighting, expressive detailed eyes, consistent character design, vertical 9:16 composition, no chibi, no text, no watermark'
};

export const DEFAULT_SETTINGS = {
  mode: 'mock', // 'mock' | 'api' | 'comfyui'
  llmProvider: 'gemini', // 'gemini' | 'openrouter' | 'aistudio'
  geminiApiKey: '',
  geminiModel: 'gemini-4-hydrogen',
  aistudioModel: 'gemini-4-hydrogen',
  imageProvider: 'aistudio', // 'fal' | 'aistudio'
  aistudioImageModel: 'gemini-nano-banana-3',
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
