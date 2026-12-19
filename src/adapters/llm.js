import crypto from 'node:crypto';
import { enqueueJob } from './bridge.js';
import { generateMockStoryboard, getStylePalette } from './mock.js';

const MOTION_EFFECTS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'shake'];
const SFX_TYPES = ['boom', 'whoosh', 'hit'];
const EMOTION_TYPES = ['angry', 'cold', 'calm', 'shocked', 'smug', 'sad'];
const CHAR_COLORS = ['#38bdf8', '#f472b6', '#fbbf24', '#34d399', '#a78bfa', '#fb7185'];

function extractJson(text) {
  const trimmed = (text || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('AI không trả về dữ liệu JSON hợp lệ.');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

function buildSystemPrompt({ style, duration, dialogueLang }) {
  const shotCount = duration <= 15 ? 4 : duration <= 20 ? 5 : 6;
  const perShot = Number((duration / shotCount).toFixed(1));
  const langLabel = dialogueLang === 'en' ? 'tiếng Anh tự nhiên' : 'tiếng Việt tự nhiên';

  return `Bạn là đạo diễn phim ngắn dọc 9:16 (Reels/TikTok).
Hãy chuyển ý tưởng người dùng thành JSON đúng cấu trúc sau (không thêm văn bản ngoài JSON):
{
  "title": "Tiêu đề ngắn hấp dẫn (<= 45 ký tự)",
  "logline": "Tóm tắt 1 câu",
  "sceneSetting": "Mô tả bối cảnh chung CỐ ĐỊNH cho toàn bộ các cảnh bằng tiếng Anh (kiến trúc, màu sắc, ánh sáng, không khí) để phim không bị nhảy bối cảnh",
  "characters": [
    {
      "name": "Tên nhân vật",
      "role": "Vai trò ngắn",
      "gender": "male | female",
      "voiceRole": "lead_male | lead_female | deep_male | young_female",
      "appearance": "Mô tả cố định bằng tiếng Anh: tuổi, khuôn mặt, kiểu tóc, màu mắt, trang phục đặc trưng để vẽ đồng nhất qua mọi cảnh"
    }
  ],
  "shots": [
    {
      "durationSec": ${perShot},
      "cameraType": "Loại góc máy tiếng Việt (vd: Cận cảnh, Toàn cảnh, Qua vai, Trung cảnh)",
      "motionEffect": "zoom_in | zoom_out | pan_left | pan_right | shake",
      "sfx": "boom | whoosh | hit",
      "emotion": "angry | cold | calm | shocked | smug | sad",
      "speakerIndex": 0,
      "characterIndices": [0, 1],
      "visualPrompt": "Prompt hình ảnh điện ảnh dọc 9:16 bằng tiếng Anh, giữ đúng sceneSetting, mô tả tư thế mở đầu, ánh mắt, vị trí nhân vật trong khung hình dọc không cắt mất mặt",
      "actionBeat": "Động tác cụ thể nhân vật thực hiện khớp câu thoại bằng tiếng Anh (vd: leans forward pointing finger, raises chin coldly, steps back in shock)",
      "motionPrompt": "Mô tả CHỈ HÀNH ĐỘNG & CHUYỂN ĐỘNG bằng tiếng Anh (<= 30 từ) cho Wan2.1 I2V: hành động tay/cơ thể, biểu cảm khuôn mặt, mở miệng nói rõ ràng, phản ứng của nhân vật đứng cùng và chuyển động camera mượt",
      "dialogueText": "Câu thoại ngắn giàu cảm xúc (${langLabel})",
      "subtitleText": "Phụ đề tiếng Việt ngắn gọn, tự nhiên, <= 14 từ"
    }
  ]
}
Yêu cầu đạo diễn:
- Thể loại: ${style}.
- Số cảnh (shots): đúng ${shotCount} cảnh, nối tiếp mạch hành động liên tục trong cùng một sceneSetting.
- Tạo 2 đến 3 nhân vật trưởng thành hư cấu có ngoại hình tương phản rõ (dễ phân biệt trong khung hình).
- Cảnh 1 phải mở hook mạnh ngay trong 2 giây đầu; cảnh cuối tạo cú twist/cliffhanger; hành động (actionBeat/motionPrompt) PHẢI khớp 100% với nội dung câu thoại (dialogueText).`;
}

function normalizeStoryboard(raw, { idea, style, duration, dialogueLang }) {
  const palette = getStylePalette(style);
  const rawChars = Array.isArray(raw?.characters) && raw.characters.length > 0
    ? raw.characters.slice(0, 4)
    : [{ name: 'Nhân vật chính', role: 'Chính', appearance: 'young adult, cinematic modern outfit' }];

  const VALID_VOICE_ROLES = ['lead_male', 'lead_female', 'deep_male', 'young_female'];
  const characters = rawChars.map((c, idx) => {
    const rawGender = String(c?.gender || '').toLowerCase();
    const gender = rawGender === 'female' ? 'female' : rawGender === 'male' ? 'male' : (idx % 2 === 1 ? 'female' : 'male');
    const rawVoice = String(c?.voiceRole || '').toLowerCase();
    const fallbackVoice = gender === 'female'
      ? (idx >= 2 ? 'young_female' : 'lead_female')
      : (idx >= 2 ? 'deep_male' : 'lead_male');
    const voiceRole = VALID_VOICE_ROLES.includes(rawVoice) ? rawVoice : fallbackVoice;
    return {
      id: crypto.randomUUID(),
      name: String(c?.name || `Nhân vật ${idx + 1}`).trim(),
      role: String(c?.role || 'Vai phụ').trim(),
      gender,
      voiceRole,
      appearance: String(c?.appearance || 'adult character, cinematic lighting').trim(),
      color: CHAR_COLORS[idx % CHAR_COLORS.length]
    };
  });

  const rawShots = Array.isArray(raw?.shots) && raw.shots.length > 0 ? raw.shots : [];
  if (rawShots.length === 0) {
    throw new Error('Kịch bản trả về không có cảnh quay nào.');
  }

  const sceneSetting = String(raw?.sceneSetting || '').trim();
  const defaultDur = Number((duration / rawShots.length).toFixed(1));
  const shots = rawShots.map((s, idx) => {
    const spIdx = Number.isInteger(s?.speakerIndex) && characters[s.speakerIndex]
      ? s.speakerIndex
      : idx % characters.length;
    const speaker = characters[spIdx];
    const rawIndices = Array.isArray(s?.characterIndices)
      ? s.characterIndices.filter((i) => Number.isInteger(i) && characters[i])
      : [];
    const charIdSet = new Set([speaker.id, ...rawIndices.map((i) => characters[i].id)]);
    const dur = Number(s?.durationSec);
    const motion = MOTION_EFFECTS.includes(s?.motionEffect)
      ? s.motionEffect
      : MOTION_EFFECTS[idx % MOTION_EFFECTS.length];
    const sfx = SFX_TYPES.includes(s?.sfx) ? s.sfx : SFX_TYPES[idx % SFX_TYPES.length];
    const emotion = EMOTION_TYPES.includes(String(s?.emotion || '').toLowerCase())
      ? String(s.emotion).toLowerCase()
      : 'calm';
    const sub = String(s?.subtitleText || s?.dialogueText || '...').trim();
    const dlg = String(s?.dialogueText || sub).trim();
    const baseVisual = String(s?.visualPrompt || `${speaker.appearance}, vertical 9:16 cinema`).trim();
    const visualPrompt = sceneSetting && !baseVisual.toLowerCase().includes(sceneSetting.slice(0, 20).toLowerCase())
      ? `${baseVisual}. Setting: ${sceneSetting}`
      : baseVisual;

    return {
      id: crypto.randomUUID(),
      orderIndex: idx,
      durationSec: Number.isFinite(dur) && dur >= 1.5 && dur <= 10 ? Number(dur.toFixed(1)) : Math.max(2, defaultDur),
      cameraType: String(s?.cameraType || 'Trung cảnh').trim(),
      motionEffect: motion,
      sfx,
      emotion,
      bgColor: palette.colors[idx % palette.colors.length],
      accentColor: palette.accent,
      characterIds: Array.from(charIdSet),
      speakerName: speaker.name,
      visualPrompt,
      actionBeat: String(s?.actionBeat || '').trim(),
      motionPrompt: String(s?.motionPrompt || '').trim(),
      dialogueText: dlg || (dialogueLang === 'en' ? '...' : '...'),
      subtitleText: sub,
      status: 'pending',
      imagePath: null,
      clipPath: null,
      takeNumber: 1
    };
  });

  return {
    title: String(raw?.title || idea?.slice(0, 42) || 'Phim ngắn AI').trim(),
    logline: String(raw?.logline || idea || '').trim(),
    sceneSetting,
    characters,
    shots
  };
}

async function callGemini({ settings, systemPrompt, userPrompt }) {
  if (!settings.geminiApiKey) {
    throw new Error('Chưa nhập Gemini API key trong mục Cài đặt.');
  }
  const model = settings.geminiModel || 'gemini-4-hydrogen';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.85
      }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Gemini API lỗi: ${msg}`);
  }
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return extractJson(text);
}

async function callAiStudio({ settings, systemPrompt, userPrompt }) {
  const text = await enqueueJob({
    systemText: systemPrompt,
    userText: userPrompt,
    model: settings.aistudioModel || 'gemini-4-hydrogen',
    temperature: 0.85
  });
  return extractJson(text);
}

async function callOpenRouter({ settings, systemPrompt, userPrompt }) {
  if (!settings.openrouterApiKey) {
    throw new Error('Chưa nhập OpenRouter API key trong mục Cài đặt.');
  }
  const model = settings.openrouterModel || 'deepseek/deepseek-chat';
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.openrouterApiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.85,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(`OpenRouter API lỗi: ${msg}`);
  }
  const text = data?.choices?.[0]?.message?.content || '';
  return extractJson(text);
}

export async function generateStoryboard({ idea, style, duration, dialogueLang, mode, settings }) {
  if (mode === 'mock') {
    return generateMockStoryboard({ idea, style, duration, dialogueLang });
  }

  const systemPrompt = buildSystemPrompt({ style, duration, dialogueLang });
  const userPrompt = `Ý tưởng phim: ${idea}`;

  if (mode === 'comfyui') {
    // Allow using configured LLM key for scriptwriting even when rendering media on ComfyUI;
    // otherwise fall back to mock storyboard so user can still test ComfyUI media step.
    if (settings.llmProvider === 'aistudio') {
      const raw = await callAiStudio({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang });
    }
    if (settings.llmProvider === 'openrouter' && settings.openrouterApiKey) {
      const raw = await callOpenRouter({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang });
    }
    if (settings.geminiApiKey) {
      const raw = await callGemini({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang });
    }
    return generateMockStoryboard({ idea, style, duration, dialogueLang });
  }

  // mode === 'api'
  const call = settings.llmProvider === 'aistudio' ? callAiStudio
    : settings.llmProvider === 'openrouter' ? callOpenRouter
    : callGemini;
  const raw = await call({ settings, systemPrompt, userPrompt });

  return normalizeStoryboard(raw, { idea, style, duration, dialogueLang });
}
