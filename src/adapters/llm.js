import crypto from 'node:crypto';
import { enqueueJob } from './bridge.js';
import { generateMockStoryboard, getStylePalette } from './mock.js';

const MOTION_EFFECTS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'shake'];
const SFX_TYPES = ['boom', 'whoosh', 'hit'];
const EMOTION_TYPES = ['angry', 'cold', 'calm', 'shocked', 'smug', 'sad'];
const SPEAKER_POSITIONS = ['left', 'right', 'center'];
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
  const shotCount = duration <= 15 ? 4 : duration <= 20 ? 5 : duration <= 30 ? 7 : duration <= 45 ? 9 : 12;
  const perShot = Number((duration / shotCount).toFixed(1));
  const langLabel = dialogueLang === 'en' ? 'tiếng Anh tự nhiên' : 'tiếng Việt tự nhiên';

  return `Bạn là đạo diễn + biên kịch tiểu thuyết phim ngắn dọc 9:16 (Reels/TikTok) đẳng cấp điện ảnh.
Người dùng sẽ chỉ đưa ra ý tưởng ĐẠI KHÁI. Nhiệm vụ của bạn là TỰ MỞ RỘNG thành kịch bản chi tiết, sắc nét như viết truyện rồi xuất đúng cấu trúc JSON sau (không thêm văn bản ngoài JSON):
{
  "title": "Tiêu đề ngắn hấp dẫn (<= 45 ký tự)",
  "logline": "Tóm tắt kịch tính 1-2 câu",
  "sceneSetting": "Mô tả bối cảnh chung CỐ ĐỊNH và giàu chi tiết thị giác cho toàn bộ các cảnh bằng tiếng Anh (kiến trúc, vật liệu, nguồn sáng, màu sắc, không khí) để phim đồng nhất 100%",
  "characters": [
    {
      "name": "Tên nhân vật",
      "role": "Vai trò & vị thế quyền lực ngắn",
      "gender": "male | female",
      "voiceRole": "lead_male | lead_female | deep_male | young_female",
      "appearance": "Mô tả ngoại hình CỐ ĐỊNH bằng tiếng Anh: tuổi (25+), đường nét khuôn mặt, kiểu tóc, màu mắt, trang phục & phụ kiện đặc trưng để vẽ đồng nhất qua mọi cảnh"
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
      "speakerPosition": "left | right | center",
      "characterIndices": [0, 1],
      "narrativeBeat": "Mô tả tiểu thuyết ngắn bằng tiếng Việt (1-2 câu): tả hành động vật lý, vi biểu cảm, ánh mắt, thế cờ quyền lực giữa các nhân vật (Show, don't tell)",
      "visualPrompt": "Prompt hình ảnh điện ảnh dọc 9:16 bằng tiếng Anh, giữ đúng sceneSetting, ghi RÕ vị trí trái/phải/giữa của người nói khớp với speakerPosition, tư thế mở đầu, ánh mắt, khung hình dọc không cắt mất đầu/mặt",
      "actionBeat": "Chuỗi động tác vật lý cụ thể bằng tiếng Anh CHỈ dùng cử chỉ cơ thể hoặc đạo cụ ĐÃ CẦM SẴN trong visualPrompt (vd: crosses arms coldly, points finger sharply, raises chin while glaring)",
      "motionPrompt": "Mô tả CHỈ HÀNH ĐỘNG & DIỄN XUẤT bằng tiếng Anh (<= 32 từ) cho Wan2.1 I2V: cử chỉ tay/đầu tự nhiên, vi biểu cảm mắt/mày, mở miệng nói rõ ràng, phản ứng của người nghe, camera êm (TUYỆT ĐỐI KHÔNG tự mọc thêm đồ vật mới không có trong visualPrompt)",
      "dialogueText": "Câu thoại sắc bén có tầng nghĩa (${langLabel}), cấm thoại giải thích hộ",
      "subtitleText": "Phụ đề tiếng Việt ngắn gọn, tự nhiên, <= 14 từ"
    }
  ]
}

[CHẾ ĐỘ TƯ DUY & BÚT PHÁP ĐẠO DIỄN CHUYÊN SÂU]:
1. Suy luận ngầm trước khi viết: Tự phân tích động cơ thật, điểm yếu, ranh giới tâm lý và thế cờ quyền lực giữa các nhân vật; tính trước ít nhất 1 cú bẻ lái hoặc phản ứng ngoài dự đoán thay vì đi đường thẳng dễ đoán.
2. Tả hiện trường, cấm giải nghĩa (Show, don't tell): Truyền tải áp lực và tâm lý thuần túy qua hành động vật lý, thần thái, khoảng cách đứng, vi phản xạ (siết tay, nheo mắt, nghiêng cằm, im lặng 1 nhịp) — tuyệt đối không viết lời giải thích cảm xúc.
3. Đối thoại có tầng nghĩa, cấm NPC thuyết minh: Nhân vật chỉ nói đúng thứ phục vụ lợi ích/tâm cơ thật — biết giấu bài, nói nửa vời hoặc phản đòn lạnh lùng; cấm tự giải thích lai lịch hay thoại làm màu rập khuôn.
4. Khóa vị trí người nói (speakerPosition): Nếu trong cảnh có 2-3 người, BẮT BUỘC đặt người nói rõ ràng ở bên trái ("left"), bên phải ("right") hoặc chính giữa tiền cảnh ("center") khớp 100% với visualPrompt để AI nhép miệng khóa đúng mặt người nói.
5. Chống morph bàn tay & đạo cụ cho Wan2.1: Mọi đạo cụ (nhẫn, còng tay, điện thoại, ly rượu, tập hồ sơ...) nếu xuất hiện trong actionBeat/motionPrompt thì BẮT BUỘC đã phải nằm sẵn trên tay nhân vật trong visualPrompt; nếu không, chỉ dùng động tác cơ thể sạch (khoanh tay, chỉ tay, quay đầu, nâng cằm, bước tới, nheo mắt, nhếch môi).
6. Cấu trúc phim ngắn:
   - Thể loại: ${style}. Số cảnh: đúng ${shotCount} cảnh liên mạch trong cùng 1 sceneSetting.
   - Tạo 2-3 nhân vật trưởng thành hư cấu (25+) có ngoại hình & trang phục tương phản rõ.
   - Cảnh 1 mở hook xung đột ngay trong 2 giây đầu; cảnh cuối khép lại sắc bén tại một biến số mới hoặc cú lật kèo còn bỏ ngỏ (cliffhanger), KHÔNG tóm tắt hay triết lý kết bài.`;
}

function normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters = [] }) {
  const palette = getStylePalette(style);
  const VALID_VOICE_ROLES = ['lead_male', 'lead_female', 'deep_male', 'young_female'];
  const hasLocked = Array.isArray(lockedCharacters) && lockedCharacters.length > 0;
  const rawChars = hasLocked
    ? lockedCharacters
    : (Array.isArray(raw?.characters) && raw.characters.length > 0
      ? raw.characters.slice(0, 4)
      : [{ name: 'Nhân vật chính', role: 'Chính', appearance: 'young adult, cinematic modern outfit' }]);

  const characters = rawChars.map((c, idx) => {
    const rawGender = String(c?.gender || '').toLowerCase();
    const gender = rawGender === 'female' ? 'female' : rawGender === 'male' ? 'male' : (idx % 2 === 1 ? 'female' : 'male');
    const rawVoice = String(c?.voiceRole || '').toLowerCase();
    const fallbackVoice = gender === 'female'
      ? (idx >= 2 ? 'young_female' : 'lead_female')
      : (idx >= 2 ? 'deep_male' : 'lead_male');
    const voiceRole = VALID_VOICE_ROLES.includes(rawVoice) ? rawVoice : fallbackVoice;
    return {
      id: c?.id || crypto.randomUUID(),
      name: String(c?.name || `Nhân vật ${idx + 1}`).trim(),
      role: String(c?.role || 'Vai phụ').trim(),
      gender,
      voiceRole,
      appearance: String(c?.appearance || 'adult character, cinematic lighting').trim(),
      color: c?.color || CHAR_COLORS[idx % CHAR_COLORS.length],
      avatarPath: c?.avatarPath || null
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
    const rawPos = String(s?.speakerPosition || '').toLowerCase().trim();
    const speakerPosition = SPEAKER_POSITIONS.includes(rawPos) ? rawPos : 'auto';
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
      speakerPosition,
      narrativeBeat: String(s?.narrativeBeat || '').trim(),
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

export async function generateStoryboard({
  idea,
  style,
  duration,
  dialogueLang,
  mode,
  settings,
  lockedCharacters = [],
  previousLogline = ''
}) {
  if (mode === 'mock') {
    return generateMockStoryboard({ idea, style, duration, dialogueLang });
  }

  const systemPrompt = buildSystemPrompt({ style, duration, dialogueLang });
  let userPrompt = `Ý tưởng phim: ${idea}`;
  if (Array.isArray(lockedCharacters) && lockedCharacters.length > 0) {
    const castList = lockedCharacters
      .map((c, i) => `  [${i}] ${c.name} (${c.role}, ${c.gender}): ${c.appearance}`)
      .join('\n');
    userPrompt += `\n\n[PHẦN TIẾP THEO — BẮT BUỘC GIỮ NGUYÊN DÀN NHÂN VẬT THEO ĐÚNG THỨ TỰ CHỈ SỐ]:\n${castList}`;
    if (previousLogline) {
      userPrompt += `\nTóm tắt tập trước: ${previousLogline}\nHãy nối tiếp trực tiếp diễn biến kịch tính từ cú kết tập trước, giữ nguyên tên, ngoại hình và trang phục nhân vật.`;
    }
  }

  if (mode === 'comfyui') {
    if (settings.llmProvider === 'aistudio') {
      const raw = await callAiStudio({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters });
    }
    if (settings.llmProvider === 'openrouter' && settings.openrouterApiKey) {
      const raw = await callOpenRouter({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters });
    }
    if (settings.geminiApiKey) {
      const raw = await callGemini({ settings, systemPrompt, userPrompt });
      return normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters });
    }
    return generateMockStoryboard({ idea, style, duration, dialogueLang });
  }

  // mode === 'api'
  const call = settings.llmProvider === 'aistudio' ? callAiStudio
    : settings.llmProvider === 'openrouter' ? callOpenRouter
    : callGemini;
  const raw = await call({ settings, systemPrompt, userPrompt });

  return normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters });
}
