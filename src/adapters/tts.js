import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CACHE_DIR } from '../store.js';

const execFileAsync = promisify(execFile);

const EDGE_VOICES = {
  vi: {
    lead_male: { voice: 'vi-VN-NamMinhNeural', rate: '+4%', pitch: '+0Hz' },
    deep_male: { voice: 'vi-VN-NamMinhNeural', rate: '-4%', pitch: '-12Hz' },
    lead_female: { voice: 'vi-VN-HoaiMyNeural', rate: '+2%', pitch: '+0Hz' },
    young_female: { voice: 'vi-VN-HoaiMyNeural', rate: '+6%', pitch: '+8Hz' }
  },
  en: {
    lead_male: { voice: 'en-US-AndrewNeural', rate: '+2%', pitch: '+0Hz' },
    deep_male: { voice: 'en-US-BrianNeural', rate: '-4%', pitch: '-8Hz' },
    lead_female: { voice: 'en-US-AvaNeural', rate: '+2%', pitch: '+0Hz' },
    young_female: { voice: 'en-US-EmmaNeural', rate: '+5%', pitch: '+4Hz' }
  }
};

// Pitch/tempo shaping cho fallback Google TTS (giúp phân biệt nam/nữ/phản diện)
const PITCH_SHAPING = {
  lead_male: { rateMul: 0.85, tempo: 1.18 },
  deep_male: { rateMul: 0.76, tempo: 1.24 },
  lead_female: { rateMul: 1.03, tempo: 1.00 },
  young_female: { rateMul: 1.09, tempo: 0.96 }
};

// Điều chỉnh nhịp thoại & cao độ nhẹ theo cảm xúc cảnh (khớp biểu cảm hành động)
const EMOTION_MOD = {
  angry: { tempoMul: 1.07, rateMul: 1.02, edgeRateDelta: 8, edgePitchDelta: 4 },
  smug: { tempoMul: 1.04, rateMul: 1.00, edgeRateDelta: 4, edgePitchDelta: 0 },
  smirk: { tempoMul: 1.03, rateMul: 1.00, edgeRateDelta: 3, edgePitchDelta: 0 },
  shocked: { tempoMul: 1.06, rateMul: 1.04, edgeRateDelta: 7, edgePitchDelta: 6 },
  shock: { tempoMul: 1.06, rateMul: 1.04, edgeRateDelta: 7, edgePitchDelta: 6 },
  cold: { tempoMul: 0.94, rateMul: 0.97, edgeRateDelta: -6, edgePitchDelta: -4 },
  sad: { tempoMul: 0.92, rateMul: 0.98, edgeRateDelta: -8, edgePitchDelta: -3 },
  cry: { tempoMul: 0.90, rateMul: 0.99, edgeRateDelta: -10, edgePitchDelta: -2 },
  fear: { tempoMul: 1.05, rateMul: 1.03, edgeRateDelta: 6, edgePitchDelta: 5 },
  whisper: { tempoMul: 0.92, rateMul: 0.96, edgeRateDelta: -8, edgePitchDelta: -6 },
  happy: { tempoMul: 1.04, rateMul: 1.02, edgeRateDelta: 5, edgePitchDelta: 4 },
  calm: { tempoMul: 1.00, rateMul: 1.00, edgeRateDelta: 0, edgePitchDelta: 0 }
};

let edgeTtsChecked = false;
let edgeTtsAvailable = false;

async function hasEdgeTts() {
  if (edgeTtsChecked) return edgeTtsAvailable;
  edgeTtsChecked = true;
  try {
    await execFileAsync('edge-tts', ['--version'], { timeout: 3000 });
    edgeTtsAvailable = true;
  } catch {
    edgeTtsAvailable = false;
  }
  return edgeTtsAvailable;
}

export async function getAudioDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath
      ],
      { timeout: 10000 }
    );
    const val = Number((stdout || '').trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

function parseSignedInt(str) {
  const m = String(str || '0').match(/-?\d+/);
  return m ? Number(m[0]) : 0;
}

function getEdgeVoiceParams({ voiceRole, emotion, lang }) {
  const langKey = lang === 'en' ? 'en' : 'vi';
  const cfg = EDGE_VOICES[langKey][voiceRole] || EDGE_VOICES[langKey].lead_male;
  const emo = EMOTION_MOD[emotion] || EMOTION_MOD.calm;
  const rateNum = parseSignedInt(cfg.rate) + (emo.edgeRateDelta || 0);
  const pitchNum = parseSignedInt(cfg.pitch) + (emo.edgePitchDelta || 0);
  return {
    voice: cfg.voice,
    rate: `${rateNum >= 0 ? '+' : ''}${rateNum}%`,
    pitch: `${pitchNum >= 0 ? '+' : ''}${pitchNum}Hz`
  };
}

/**
 * Ưu tiên gọi endpoint /tts trên Colab Worker (chạy edge-tts>=7.3 mới nhất -> giọng Neural NamMinh / HoaiMy cực tự nhiên).
 */
async function tryWorkerEdgeTts({ serverUrl, text, voiceRole, emotion, lang, rawPath }) {
  const baseUrl = String(serverUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return false;
  const params = getEdgeVoiceParams({ voiceRole, emotion, lang });
  const res = await fetch(`${baseUrl}/tts`, {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, ...params })
  });
  if (!res.ok) throw new Error(`Worker TTS HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 300) throw new Error('Worker TTS trả audio rỗng.');
  fs.writeFileSync(rawPath, buf);
  return true;
}

function splitTextChunks(text, maxLen = 175) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];
  const words = cleaned.split(' ');
  const chunks = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if (`${cur} ${w}`.length <= maxLen) cur = `${cur} ${w}`;
    else {
      chunks.push(cur);
      cur = w;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

async function tryEdgeTtsCli({ text, voiceRole, emotion, lang, rawPath }) {
  const params = getEdgeVoiceParams({ voiceRole, emotion, lang });
  await execFileAsync(
    'edge-tts',
    [
      '--voice', params.voice,
      `--rate=${params.rate}`,
      `--pitch=${params.pitch}`,
      '--text', text,
      '--write-media', rawPath
    ],
    { timeout: 25000 }
  );
  return fs.existsSync(rawPath) && fs.statSync(rawPath).size > 200;
}

async function fetchGoogleTtsChunk(chunk, lang) {
  const tl = lang === 'en' ? 'en' : 'vi';
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${tl}&q=${encodeURIComponent(chunk)}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
  });
  if (!res.ok) throw new Error(`Google TTS HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function tryGoogleTts({ text, lang, rawPath }) {
  const chunks = splitTextChunks(text, 175);
  if (chunks.length === 0) return false;
  const buffers = [];
  for (const ch of chunks) {
    buffers.push(await fetchGoogleTtsChunk(ch, lang));
  }
  fs.writeFileSync(rawPath, Buffer.concat(buffers));
  return fs.existsSync(rawPath) && fs.statSync(rawPath).size > 200;
}

async function shapeAndNormalizeVoice({ rawPath, outPath, voiceRole, emotion = 'calm', applyPitch }) {
  const baseFilter = [];
  const emo = EMOTION_MOD[emotion] || EMOTION_MOD.calm;
  if (applyPitch) {
    const sh = PITCH_SHAPING[voiceRole] || PITCH_SHAPING.lead_female;
    const finalRateMul = sh.rateMul * emo.rateMul;
    const finalTempo = Math.max(0.75, Math.min(1.45, sh.tempo * emo.tempoMul));
    if (Math.abs(finalRateMul - 1) > 0.01) {
      const targetSr = Math.round(24000 * finalRateMul);
      baseFilter.push('aresample=24000', `asetrate=${targetSr}`, 'aresample=48000', `atempo=${finalTempo.toFixed(3)}`);
    } else {
      baseFilter.push('aresample=48000');
      if (Math.abs(finalTempo - 1) > 0.02) baseFilter.push(`atempo=${finalTempo.toFixed(3)}`);
    }
  } else {
    baseFilter.push('aresample=48000');
  }
  // Cắt sạch khoảng lặng đầu/cuối (-38dB) + đệm đúng 40ms mở khẩu hình để nhân vật bật thoại ngay từ 0.04s khớp Wav2Lip/MuseTalk
  baseFilter.push(
    'silenceremove=start_periods=1:start_duration=0.04:start_threshold=-38dB:detection=peak',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0.05:start_threshold=-38dB:detection=peak',
    'areverse',
    'adelay=40|40',
    'apad=pad_dur=0.06',
    'aformat=channel_layouts=stereo',
    'loudnorm=I=-14:TP=-1.5:LRA=9'
  );

  await execFileAsync(
    'ffmpeg',
    [
      '-hide_banner', '-y',
      '-i', rawPath,
      '-af', baseFilter.join(','),
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      outPath
    ],
    {
      env: { ...process.env, TEMP: CACHE_DIR, TMP: CACHE_DIR },
      timeout: 20000
    }
  );
}

export async function synthesizeShotVoice({
  text,
  voiceRole = 'lead_male',
  emotion = 'calm',
  lang = 'vi',
  outputName,
  projectDir,
  motionServerUrl = ''
}) {
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleanText || cleanText === '...') return null;

  const outPath = path.join(projectDir, outputName);
  const rawPath = path.join(projectDir, `_raw_${outputName}`);
  let provider = null;

  // 1. Ưu tiên Edge Neural TTS qua Colab Worker (giọng NamMinh/HoaiMy siêu tự nhiên, không cần Python trên Windows)
  if (motionServerUrl) {
    try {
      const ok = await tryWorkerEdgeTts({ serverUrl: motionServerUrl, text: cleanText, voiceRole, emotion, lang, rawPath });
      if (ok) provider = 'edge-neural-worker';
    } catch (err) {
      console.warn('[tts] Worker Edge Neural TTS lỗi, thử fallback:', err.message);
    }
  }

  // 2. Fallback edge-tts CLI nếu máy có cài
  if (!provider) {
    try {
      if (await hasEdgeTts()) {
        const ok = await tryEdgeTtsCli({ text: cleanText, voiceRole, emotion, lang, rawPath });
        if (ok) provider = 'edge-tts';
      }
    } catch (err) {
      console.warn('[tts] edge-tts CLI lỗi, thử google-tts:', err.message);
    }
  }

  // 3. Fallback cuối: Google TTS + emotion pitch/tempo shaping
  if (!provider) {
    try {
      const ok = await tryGoogleTts({ text: cleanText, lang, rawPath });
      if (ok) provider = 'google-tts';
    } catch (err) {
      console.warn('[tts] google-tts lỗi:', err.message);
    }
  }

  if (!provider) {
    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch { /* ignore */ }
    return null;
  }

  try {
    await shapeAndNormalizeVoice({
      rawPath,
      outPath,
      voiceRole,
      emotion,
      applyPitch: provider === 'google-tts'
    });
    const dur = await getAudioDuration(outPath);
    if (dur <= 0.1) return null;
    return {
      audioPath: outputName,
      durationSec: Number(dur.toFixed(2)),
      provider
    };
  } catch (err) {
    console.warn('[tts] FFmpeg normalize giọng đọc lỗi:', err.message);
    return null;
  } finally {
    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch { /* ignore */ }
  }
}
