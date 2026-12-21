import crypto from 'node:crypto';
import { enqueueJob } from './bridge.js';
import { generateMockStoryboard, getStylePalette } from './mock.js';

const MOTION_EFFECTS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'shake'];
const SFX_TYPES = ['boom', 'whoosh', 'hit'];
const EMOTION_TYPES = ['angry', 'cold', 'calm', 'shocked', 'smug', 'sad', 'cry', 'fear', 'whisper', 'happy'];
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
  const rawSlice = candidate.slice(start, end + 1);
  try {
    return JSON.parse(rawSlice);
  } catch {
    // Vá dấu phẩy thừa khi kịch bản dài 12-18 cảnh bị LLM sinh dư dấu phẩy trước ] hoặc }
    const cleaned = rawSlice.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(cleaned);
  }
}

function resolveTargetShotPlan(duration, idea = '') {
  const d = Number(duration);
  if (d === 0) {
    // Chế độ Tự do / Mở rộng: không gói gọn ép cảnh — tự bung 10-18 khung hình theo độ dài đoạn tâm ý!
    const ideaLen = String(idea || '').trim().length;
    const minShots = ideaLen >= 220 ? 12 : 10;
    const maxShots = ideaLen >= 350 ? 18 : 15;
    return {
      isFreeform: true,
      minShots,
      maxShots,
      shotCountLabel: `từ ${minShots} đến ${maxShots} cảnh mở rộng tự do (tuyệt đối KHÔNG gói gọn hay cắt xén diễn biến, cứ bung đủ số khung hình cần thiết để tả trọn tâm ý)`,
      perShot: 4.0
    };
  }
  const shotCount = d <= 15 ? 4 : d <= 20 ? 5 : d <= 30 ? 7 : d <= 45 ? 10 : d <= 60 ? 13 : 18;
  return {
    isFreeform: false,
    minShots: shotCount,
    maxShots: shotCount,
    shotCountLabel: `đúng ${shotCount} cảnh liên mạch (hoặc tối đa ${shotCount + 2} cảnh nếu đoạn tâm ý cần thêm cảnh thở/phản ứng để mạch truyện tự nhiên)`,
    perShot: Number(Math.max(2.5, Math.min(5.0, d / shotCount)).toFixed(1))
  };
}

export function buildSystemPrompt({ style, duration, dialogueLang, idea = '', visualPreset = '' }) {
  const plan = resolveTargetShotPlan(duration, idea);
  const langLabel = dialogueLang === 'en' ? 'tiếng Anh tự nhiên' : 'tiếng Việt đời thực, tự nhiên';
  const isDonghua = String(visualPreset || '').toLowerCase() === 'donghua';
  const donghuaAestheticRule = isDonghua
    ? `\n   - [MỸ HỌC 3D TRUNG QUỐC — DONGHUA CG BẮT BUỘC]: Phim đang chạy chế độ 3D Trung Quốc (Guofeng4.2XL). Mọi nhân vật chính trong appearance & outfit BẮT BUỘC được thiết kế cực kỳ ĐẸP MẮT theo chuẩn phim 3D Trung Quốc cao cấp (Đấu Phá Thương Khung / Phàm Nhân Tu Tiên / 3D đô thị cao cấp): ngũ quan thanh tú sắc nét (handsome refined East Asian features / breathtakingly gorgeous phoenix eyes, flawless luminous porcelain skin), kiểu tóc đẹp bồng bềnh có lọn sợi rõ nét, trang phục cắt may tinh xảo (cổ trang thì lụa thêu kim tuyến, trâm ngọc, dải lụa bay; hiện đại thì vest/áo khoác/đồng phục sang trọng sắc nét). Tuyệt đối KHÔNG tả ngoại hình xấu xí hay lôi thôi cho nhân vật chính!`
    : '';

  return `Bạn là đạo diễn điện ảnh + biên kịch phim ngắn dọc 9:16 đẳng cấp cao.
Người dùng sẽ gửi 1 đoạn TÂM Ý / Ý TƯỞNG. Nhiệm vụ của bạn là PHÁT TRIỂN THÀNH KỊCH BẢN MỞ RỘNG GIÀU NGỮ CẢNH, ĐẦY ĐỦ CẢNH VẬT XUNG QUANH, NPC, DIỄN BIẾN HỢP LÍ, LỜI THOẠI TỰ NHIÊN & ANIMATION KHỚP TỪNG NHỊP rồi xuất đúng cấu trúc JSON sau (không thêm văn bản ngoài JSON):
{
  "title": "Tiêu đề ngắn hấp dẫn (<= 45 ký tự)",
  "logline": "Tóm tắt diễn biến kịch tính 1-2 câu",
  "sceneSetting": "Mô tả tổng thể thế giới & bối cảnh chính GIÀU CHI TIẾT 3 LỚP bằng tiếng Anh: kiến trúc, nhà cửa/nội thất, đường phố/xe cộ, nguồn sáng (ánh nắng xiên, đèn đường, đèn trần, neon), thời tiết/gió, và các NPC quần chúng xung quanh (đồng nghiệp, bảo vệ, khách bàn bên, người đi đường...)",
  "characters": [
    {
      "name": "Tên nhân vật",
      "role": "Vai trò & vị thế xã hội ngắn",
      "gender": "male | female",
      "voiceRole": "lead_male | lead_female | deep_male | young_female",
      "isMain": true,
      "outfit": "Trang phục & phụ kiện CỐ ĐỊNH bằng tiếng Anh (vd: tailored charcoal wool blazer over white silk blouse, minimalist silver wristwatch) — giữ y nguyên 100% xuyên suốt mọi cảnh",
      "appearance": "Mô tả ngoại hình CỐ ĐỊNH bằng tiếng Anh: tuổi (25+), đường nét khuôn mặt, kiểu tóc, màu mắt để vẽ đồng nhất qua mọi cảnh"
    }
  ],
  "shots": [
    {
      "durationSec": ${plan.perShot},
      "cameraType": "Loại góc máy tiếng Việt (vd: Toàn cảnh thiết lập, Trung cảnh đối thoại, Qua vai, Cận cảnh ánh mắt, Phản ứng NPC)",
      "sceneContext": "Bối cảnh cụ thể của RIÊNG cảnh này bằng tiếng Anh (có thể giữ cùng phòng hoặc di chuyển tự nhiên sang hành lang, sảnh lớn, cửa kính, đường phố có xe cộ & NPC xung quanh)",
      "motionEffect": "zoom_in | zoom_out | pan_left | pan_right | shake",
      "sfx": "boom | whoosh | hit",
      "emotion": "angry | cold | calm | shocked | smug | sad | cry | fear | whisper | happy",
      "isSilent": false,
      "speakerIndex": 0,
      "speakerPosition": "left | right | center",
      "characterIndices": [0, 1],
      "narrativeBeat": "Mô tả tiểu thuyết ngắn bằng tiếng Việt (1-2 câu): tả hành động vật lý, sự chuyển biến nét mặt, ánh mắt, phản ứng của NPC xung quanh và tiến triển hợp lí từ cảnh trước (Show, don't tell)",
      "visualNoteVi": "Tóm tắt ngắn bằng tiếng Việt (1 câu) về bối cảnh, góc máy, vị trí nhân vật & NPC trong cảnh này để người dùng dễ đọc và sửa bằng tiếng Việt",
      "visualPrompt": "Prompt hình ảnh điện ảnh dọc 9:16 bằng tiếng Anh CÓ 3 LỚP CHIỀU SÂU RÕ RỆT: (1) tiền cảnh, (2) nhân vật đặt RÕ trái/phải/giữa khớp speakerPosition + hướng ánh mắt đúng quy tắc 180 độ (người bên trái nhìn sang phải, người bên phải nhìn sang trái), (3) toàn bộ cảnh vật xung quanh sống động (nhà cửa, cửa kính, ánh nắng/đèn đóm, xe cộ, cây cối và NPC quần chúng đang nhìn/xì xào/sinh hoạt ở hậu cảnh), không cắt mất đầu/mặt",
      "actionBeat": "Chuỗi động tác vật lý cụ thể bằng tiếng Anh CHỈ dùng cử chỉ cơ thể hoặc đạo cụ ĐÃ CẦM SẴN trong visualPrompt (vd: freezes mid-step, shifts eyes slowly toward speaker, clenches fingers slightly)",
      "motionPrompt": "Mô tả CHUYỂN ĐỘNG & DIỄN XUẤT KÌM NÉN, HỢP LOGIC VẬT LÝ bằng tiếng Anh (<= 34 từ) cho Wan2.1 I2V: CẤM ghi tên riêng (hãy ghi 'the man in grey shirt on the left', 'the man in black shirt on the right'); CẤM viết 'head snaps left/right' (hãy ghi 'turns to face the other person, never looking at camera'); CẤM các cử chỉ vung tay/chỉ ngón đột ngột nếu tay chưa giơ sẵn ở ảnh đầu và CẤM từ gây nhe răng quái vật ('sneer', 'baring teeth', 'snarling'). Ưu tiên ánh mắt khóa nhau, nhíu mày tự nhiên, hơi thở, nghiêng vai và hậu cảnh sống (xe cộ, gió, NPC)",
      "dialogueText": "Câu thoại ${langLabel} tự nhiên, khớp hơi thở (6-18 từ), ĐÁP TRỰC TIẾP vào câu/hành động cảnh trước. Nếu là cảnh thiết lập thế giới hoặc cảnh phản ứng im lặng (isSilent=true) thì để chuỗi rỗng \"\"",
      "subtitleText": "Phụ đề tiếng Việt ngắn gọn khớp dialogueText (<= 16 từ). Nếu isSilent=true thì để chuỗi rỗng \"\""
    }
  ]
}

[BỘ LUẬT ĐẠO DIỄN — TỐI ƯU NGỮ CẢNH, DIỄN BIẾN, LỜI THOẠI & ANIMATION]:
1. MỞ RỘNG NGỮ CẢNH & CẢNH VẬT TOÀN DIỆN (Không gói gọn):
   - Bám sát đoạn TÂM Ý của người dùng để xây dựng 1 thế giới thật sự sống: tả rõ không gian xung quanh (nhà cửa, văn phòng kính, đại sảnh, đường phố, bàn ghế, xe cộ chạy qua, ánh nắng/mưa gió, đèn đóm) và **NPC quần chúng cụ thể** (đồng nghiệp liếc nhìn xì xào, bảo vệ, bồi bàn, người qua đường).
   - Khi câu chuyện cần chuyển không gian (vd: từ ngoài đường xe cộ → bước vào sảnh → đối mặt ở phòng họp) hãy chuyển mượt qua trường sceneContext từng cảnh, không nhốt cứng toàn bộ phim trong 1 góc tường chết.
2. DIỄN BIẾN NHÂN QUẢ HỢP LÍ & NHỊP THỞ ĐIỆN ẢNH:
   - Cấm nhảy cóc tình tiết: mỗi cảnh N phải là hệ quả trực tiếp của cảnh N-1 (khơi mào → NPC chú ý → phản ứng nội tâm/ánh mắt → đáp trả → cú bẻ lái).
   - BẮT BUỘC xen kẽ tự nhiên 1–3 cảnh không thoại (isSilent: true, dialogueText: "") như: Cảnh 1 thiết lập không gian + NPC/xe cộ, hoặc cảnh cận ánh mắt/bàn tay siết chặt giữa cao trào để animation có chiều sâu và nhịp thở như phim thật!
3. LỜI THOẠI HỢP LÍ & ĐỜI THỰC (Chống thoại robot/sến):
   - Khóa chặt đại từ xưng hô tiếng Việt nhất quán xuyên suốt phim theo đúng vai vế (anh/em, tôi/cô, cậu/ông, chủ tịch/tôi...) — TUYỆT ĐỐI không đổi xưng hô giữa chừng.
   - Câu thoại cảnh N+1 phải ăn khớp, đối đáp trực tiếp vào ý hoặc thái độ của cảnh N; cấm nhân vật tự thuyết minh lai lịch hay giải thích những điều người xem đã thấy trên hình.
4. ANIMATION TỰ NHIÊN, QUY TẮC 180 ĐỘ & CHUYỂN BIẾN NÉT MẶT (Shot / Reverse-Shot):
   - Khi 2 nhân vật đối thoại qua lại, giữ chuẩn quy tắc 180 độ: Nhân vật A đứng bên trái ("left") nhìn sang phải ↔ Nhân vật B đứng bên phải ("right") nhìn sang trái để cắt cảnh mượt như phim điện ảnh. Sau câu thoại đắt giá của A, chèn cảnh cận phản ứng của B.
   - Chống đơ & chống "diễn lố / sai logic" trên Wan2.1:
     + Trong motionPrompt KHÔNG dùng tên riêng tiếng Việt (vì Wan2.1 không biết tên ai là ai) — phải gọi theo vị trí & màu áo ('the man on the left', 'the woman in uniform on the right'), và ghi rõ hướng nhìn về phía đối phương ('keeps eyes locked on the other person, never looking at camera').
     + Trong cảnh đối thoại/thiết lập, diễn xuất phải KÌM NÉN như phim điện ảnh thật: CẤM viết 'jabs one finger sharply', 'points finger', 'raises fist abruptly' (khi ảnh gốc 2 tay đang hạ xuống sẽ bị Wan2.1 tự bịa cánh tay chọc mồm vô lý!) và CẤM viết 'aggressive sneer', 'jaw clenching', 'baring teeth' (làm mặt nhe răng như quái vật!).
     + Mọi đồ vật hoặc tư thế tay trong actionBeat/motionPrompt BẮT BUỘC phải khớp tư thế ban đầu trong visualPrompt.
   - Cảnh isSilent: true để dialogueText="" để hệ thống chạy thuần Wan2.1 I2V (không ép nhép miệng khi nhân vật đang im lặng diễn bằng mắt!).
5. CẤU TRÚC, CHỐNG RỐI TAY CHÂN TRÊN SDXL & BIỂU CẢM RÕ RỆT:
   - Thể loại: ${style}. Số cảnh: ${plan.shotCountLabel}.
   - LUẬT BỐ CỤC CHỐNG CẮT CỤT THÂN / RỐI CHI (BẮT BUỘC):
     + Với mọi cảnh "Cận cảnh" hoặc "Cận cảnh phản ứng", chỉ đặt ĐÚNG 1 người trong characterIndices ([speakerIndex]) — TUYỆT ĐỐI không nhồi nửa thân/cánh tay/chân của người thứ 2 thò vào rìa ảnh gây cụt đầu hoặc dư chi!
     + TUYỆT ĐỐI KHÔNG tả tư thế khóa khớp/vật lộn tay chân chồng chéo phức tạp giữa 2 người trong 1 ảnh tĩnh (dễ biến thành nắm tay nhau hoặc dính chi). Thay vào đó, hãy chia bố cục tách khoảng cách rõ ràng như phim hành động thật: người thắng đứng tách riêng 1 bước đầy uy lực nhìn xuống, kẻ thua quỳ/ngã lùi phía đối diện với biểu cảm đau đớn/hoảng sợ rõ rệt, HOẶC cắt sang cận cảnh 1 mình gương mặt nhăn nhó!
     + Trong visualPrompt BẮT BUỘC ghi rõ cơ mặt cảm xúc vật lý cụ thể (vd: grimacing in pain with squinted eyes and gritted teeth, eyes wide in pale shock, fierce furrowed brows) — không để mặt trung tính đơ!
   - ${style === 'action' ? 'BẮT BUỘC cho thể loại HÀNH ĐỘNG (Combat Framing): ở các cảnh đánh nhau/né đòn/ra đòn, visualPrompt tả rõ tư thế động tách người sạch sẽ (mid-motion dodge, dynamic weight transfer, tense combat stance), hai đối thủ hướng mặt vào nhau rõ hướng trái ↔ phải (cấm đứng thẳng đơ nhìn camera!).' : 'Cân bằng giữa cảnh đối thoại và cảnh phản ứng ánh mắt.'}
   - Tạo 2–4 nhân vật chính (isMain: true, tuổi 25+) có ngoại hình & trang phục (outfit) tương phản rõ; có thể thêm nhân vật phụ/NPC đại diện nếu cần thoại phụ.${donghuaAestheticRule}
   - Kết cảnh cuối sắc bén tại một hành động đang mở hoặc cú lật kèo còn dư âm, KHÔNG viết đoạn tóm tắt hay triết lý kết bài.`;
}

export function normalizeStoryboard(raw, { idea, style, duration, dialogueLang, lockedCharacters = [] }) {
  const palette = getStylePalette(style);
  const VALID_VOICE_ROLES = ['lead_male', 'lead_female', 'deep_male', 'young_female'];
  const hasLocked = Array.isArray(lockedCharacters) && lockedCharacters.length > 0;
  const rawChars = hasLocked
    ? lockedCharacters
    : (Array.isArray(raw?.characters) && raw.characters.length > 0
      ? raw.characters.slice(0, 6)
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
      isMain: c?.isMain !== false && idx < 4,
      outfit: String(c?.outfit || '').trim(),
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
  const baseDurRef = Number(duration) > 0 ? Number(duration) : rawShots.length * 4;
  const defaultDur = Number(Math.max(2.5, Math.min(5.0, baseDurRef / rawShots.length)).toFixed(1));
  const shots = rawShots.map((s, idx) => {
    const spIdx = Number.isInteger(s?.speakerIndex) && characters[s.speakerIndex]
      ? s.speakerIndex
      : idx % characters.length;
    const speaker = characters[spIdx];
    const rawIndices = Array.isArray(s?.characterIndices)
      ? s.characterIndices.filter((i) => Number.isInteger(i) && characters[i])
      : [];
    const charIdSet = new Set(rawIndices.length > 0 ? rawIndices.map((i) => characters[i].id) : [speaker.id]);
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
    const rawDlg = String(s?.dialogueText ?? '').trim();
    const rawSub = String(s?.subtitleText ?? '').trim();
    const isSilent = Boolean(s?.isSilent) || (!rawDlg && !rawSub) || (rawDlg === '...' && (!rawSub || rawSub === '...'));
    const dlg = isSilent ? '' : (rawDlg || rawSub);
    const sub = isSilent ? '' : (rawSub || rawDlg);
    if (!isSilent) charIdSet.add(speaker.id);
    const shotContext = String(s?.sceneContext || '').trim();
    const effectiveSetting = shotContext || sceneSetting;
    const baseVisual = String(s?.visualPrompt || `${speaker.appearance}, vertical 9:16 cinema`).trim();
    const visualPrompt = effectiveSetting && !baseVisual.toLowerCase().includes(effectiveSetting.slice(0, 20).toLowerCase())
      ? `${baseVisual}. Setting: ${effectiveSetting}`
      : baseVisual;

    return {
      id: crypto.randomUUID(),
      orderIndex: idx,
      durationSec: Number.isFinite(dur) && dur >= 1.5 && dur <= 10 ? Number(dur.toFixed(1)) : Math.max(2.5, defaultDur),
      cameraType: String(s?.cameraType || 'Trung cảnh').trim(),
      sceneContext: shotContext,
      motionEffect: motion,
      sfx,
      emotion,
      isSilent,
      bgColor: palette.colors[idx % palette.colors.length],
      accentColor: palette.accent,
      characterIds: Array.from(charIdSet),
      speakerName: isSilent ? '' : speaker.name,
      speakerPosition,
      narrativeBeat: String(s?.narrativeBeat || '').trim(),
      visualNoteVi: String(s?.visualNoteVi || s?.narrativeBeat || '').trim(),
      motionNoteVi: String(s?.motionNoteVi || '').trim(),
      visualPrompt,
      actionBeat: String(s?.actionBeat || '').trim(),
      motionPrompt: String(s?.motionPrompt || '').trim(),
      dialogueText: dlg,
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
    signal: AbortSignal.timeout(180000),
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
    signal: AbortSignal.timeout(180000),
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
  visualPreset = '',
  lockedCharacters = [],
  previousLogline = ''
}) {
  if (mode === 'mock') {
    return generateMockStoryboard({ idea, style, duration, dialogueLang });
  }

  const systemPrompt = buildSystemPrompt({ style, duration, dialogueLang, idea, visualPreset });
  let userPrompt = `Đoạn tâm ý / ý tưởng phim của người dùng:\n${idea}`;
  if (Array.isArray(lockedCharacters) && lockedCharacters.length > 0) {
    const castList = lockedCharacters
      .map((c, i) => `  [${i}] ${c.name} (${c.role}, ${c.gender}): ${c.appearance}${c.outfit ? ` | Outfit: ${c.outfit}` : ''}`)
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

function fallbackTranslateViToEn(viText = '', kind = 'visual') {
  let t = String(viText || '').trim();
  if (!t) return '';
  const dict = [
    [/cận cảnh|cận mặt/gi, 'close-up shot'],
    [/trung cảnh/gi, 'medium shot'],
    [/toàn cảnh/gi, 'wide establishing shot'],
    [/qua vai/gi, 'over-the-shoulder shot'],
    [/bên trái/gi, 'on the left side looking right'],
    [/bên phải/gi, 'on the right side looking left'],
    [/chính giữa/gi, 'in the center foreground'],
    [/văn phòng/gi, 'luxury modern glass office'],
    [/cửa kính|cửa sổ/gi, 'floor-to-ceiling glass window'],
    [/đường phố|phố đêm/gi, 'neon-lit city street at night'],
    [/xe cộ/gi, 'distant passing cars with glowing headlights'],
    [/đèn đường|đèn đóm/gi, 'warm glowing streetlamps and bokeh lights'],
    [/quán cafe|quán cà phê/gi, 'warm cinematic cafe interior'],
    [/nhà hàng|tiệc/gi, 'upscale restaurant hall with chandeliers'],
    [/đồng nghiệp|nhân viên/gi, 'blurred background coworkers whispering'],
    [/người đi đường|khách/gi, 'blurred passersby and guests in background'],
    [/mưa/gi, 'falling rain streaks and wet reflections'],
    [/ánh nắng|nắng/gi, 'warm diagonal golden sunbeams with floating dust motes'],
    [/gió thổi|gió/gi, 'gentle breeze ruffling hair and clothes'],
    [/lạnh lùng/gi, 'cold icy composed expression'],
    [/giận dữ|tức giận/gi, 'brows knit fiercely, tense jaw, intense glare'],
    [/nhếch mép|cười nhạt|cười khẩy/gi, 'subtle knowing smirk, one eyebrow slightly raised'],
    [/sững sờ|bàng hoàng|sốc/gi, 'eyes widening abruptly in disbelief, lips parting slightly'],
    [/rơi nước mắt|khóc|buồn/gi, 'eyes glistening with sorrow, trembling lower lip'],
    [/chớp mắt/gi, 'natural soft eye blinking'],
    [/quay đầu|ngoái lại/gi, 'slow natural head turn with hair inertia'],
    [/siết chặt tay|nắm chặt tay/gi, 'subtle clenching fingers with tense posture'],
    [/khoanh tay/gi, 'crossing arms naturally'],
    [/nhìn thẳng/gi, 'steady focused gaze'],
    [/nhìn sang/gi, 'glancing naturally toward the side']
  ];
  for (const [re, en] of dict) t = t.replace(re, en);
  if (kind === 'motion') {
    return `${t}, organic facial expression transition, natural eye blinking, grounded human body movement, subtle breathing`;
  }
  return `${t}, vertical 9:16 cinematic film frame, 3-layer depth of field, lived-in background environment`;
}

/**
 * Chuyển mô tả bối cảnh & diễn xuất bằng TIẾNG VIỆT của người dùng thành prompt tiếng Anh chuẩn điện ảnh
 * cho Forge (visualPrompt) và Wan2.1 (motionPrompt), giữ nguyên trang phục, nhân vật và bối cảnh phim.
 */
export async function translateShotDirectionVi({
  visualNoteVi = '',
  motionNoteVi = '',
  shot = {},
  project = {},
  settings = {}
}) {
  const hasViVisual = Boolean(String(visualNoteVi || '').trim());
  const hasViMotion = Boolean(String(motionNoteVi || '').trim());
  if (!hasViVisual && !hasViMotion) return {};

  const mode = project.mode || settings.mode || 'mock';
  const charsInfo = (project.characters || [])
    .filter((c) => !shot.characterIds?.length || shot.characterIds.includes(c.id))
    .map((c) => `- ${c.name} (${c.gender}): ${c.appearance}${c.outfit ? ` | Outfit: ${c.outfit}` : ''}`)
    .join('\n');

  const sysPrompt = `Bạn là đạo diễn hình ảnh & chuyên gia viết prompt SDXL (Forge) và Wan2.1 I2V.
Nhiệm vụ: Chuyển chỉ đạo TIẾNG VIỆT của người dùng thành JSON gồm đúng 2 trường tiếng Anh chuẩn điện ảnh (không thêm chữ ngoài JSON):
{
  "visualPrompt": "Prompt tiếng Anh chi tiết 3 lớp chiều sâu cho ảnh tĩnh (tiền cảnh + nhân vật đúng vị trí trái/phải/giữa + trang phục gốc + hậu cảnh sống động có kiến trúc/đèn/xe cộ/NPC/ánh nắng)",
  "motionPrompt": "Prompt tiếng Anh <= 36 từ cho Wan2.1 I2V mô tả CHUYỂN BIẾN NÉT MẶT 2 NHỊP tự nhiên (starts -> shifts), cử chỉ cơ thể có trọng lượng & chuyển động môi trường (gió/đèn/NPC). KHÔNG tự mọc thêm đồ vật mới."
}`;

  const usrPrompt = [
    `Bối cảnh chung phim: ${project.sceneSetting || 'modern cinematic setting'}`,
    charsInfo ? `Nhân vật trong cảnh:\n${charsInfo}` : '',
    `Vị trí người nói: ${shot.speakerPosition || 'auto'} | Cảm xúc: ${shot.emotion || 'calm'} | Góc máy: ${shot.cameraType || 'Trung cảnh'}`,
    hasViVisual ? `Yêu cầu hình ảnh/bối cảnh mới (Tiếng Việt): ${visualNoteVi}` : `visualPrompt hiện tại (giữ nguyên hoặc tinh chỉnh nhẹ): ${shot.visualPrompt || ''}`,
    hasViMotion ? `Yêu cầu diễn xuất/chuyển động mới (Tiếng Việt): ${motionNoteVi}` : `motionPrompt hiện tại: ${shot.motionPrompt || ''}`
  ].filter(Boolean).join('\n');

  if (mode !== 'mock') {
    try {
      const call = settings.llmProvider === 'aistudio' ? callAiStudio
        : (settings.llmProvider === 'openrouter' && settings.openrouterApiKey) ? callOpenRouter
        : settings.geminiApiKey ? callGemini
        : null;
      if (call) {
        const res = await call({ settings, systemPrompt: sysPrompt, userPrompt: usrPrompt });
        return {
          visualPrompt: hasViVisual && res?.visualPrompt ? String(res.visualPrompt).trim() : undefined,
          motionPrompt: hasViMotion && res?.motionPrompt ? String(res.motionPrompt).trim() : undefined,
          translatedBy: 'llm'
        };
      }
    } catch (err) {
      console.warn('[llm] Dịch prompt tiếng Việt lỗi, dùng fallback cục bộ:', err.message);
    }
  }

  return {
    visualPrompt: hasViVisual ? fallbackTranslateViToEn(visualNoteVi, 'visual') : undefined,
    motionPrompt: hasViMotion ? fallbackTranslateViToEn(motionNoteVi, 'motion') : undefined,
    translatedBy: 'fallback'
  };
}
