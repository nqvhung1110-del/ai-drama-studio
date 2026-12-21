import crypto from 'node:crypto';

const STYLE_PALETTES = {
  drama: {
    label: 'Drama Tổng Tài',
    colors: ['#0f172a', '#1e293b', '#312e81', '#0c4a6e', '#1f2937', '#3b0764'],
    accent: '#f59e0b'
  },
  action: {
    label: 'Hành Động',
    colors: ['#18181b', '#450a0a', '#1c1917', '#3f1d0b', '#09090b', '#27272a'],
    accent: '#ef4444'
  },
  horror: {
    label: 'Kinh Dị / Đen Tối',
    colors: ['#09090b', '#064e3b', '#1e1b4b', '#171717', '#2e1065', '#0f172a'],
    accent: '#10b981'
  },
  romance: {
    label: 'Lãng Mạn',
    colors: ['#1f1024', '#4a044e', '#3b0764', '#500724', '#1e1b4b', '#2e1065'],
    accent: '#ec4899'
  }
};

function makeShortTitle(idea, style) {
  const cleaned = (idea || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return `Phim ngắn ${STYLE_PALETTES[style]?.label || 'AI'}`;
  return cleaned.length > 42 ? `${cleaned.slice(0, 42).trim()}...` : cleaned;
}

export function getStylePalette(style) {
  return STYLE_PALETTES[style] || STYLE_PALETTES.drama;
}

export function generateMockStoryboard({ idea, style = 'drama', duration = 20, dialogueLang = 'vi' }) {
  const palette = getStylePalette(style);
  const effDur = Number(duration) > 0 ? Number(duration) : 30;
  const shotCount = effDur <= 15 ? 4 : effDur <= 20 ? 5 : 6;
  const perShot = Number((effDur / shotCount).toFixed(1));
  const title = makeShortTitle(idea, style);

  const characters = [
    {
      id: crypto.randomUUID(),
      name: style === 'action' ? 'Lâm Phong' : 'Minh Quân',
      role: 'Nhân vật chính',
      appearance: 'Nam 26 tuổi, tóc đen gọn, áo khoác dài tối màu, ánh mắt sắc lạnh',
      color: '#38bdf8'
    },
    {
      id: crypto.randomUUID(),
      name: style === 'horror' ? 'Hạ Vy' : 'Thanh Hà',
      role: 'Đối thoại chính',
      appearance: 'Nữ 24 tuổi, tóc dài, trang phục tối giản sang trọng',
      color: '#f472b6'
    },
    {
      id: crypto.randomUUID(),
      name: 'Ông Hoàng',
      role: 'Nhân vật bí ẩn',
      appearance: 'Nam 55 tuổi, vest đen, phong thái quyền lực',
      color: '#fbbf24'
    }
  ];

  const templates = {
    drama: [
      { cam: 'Toàn cảnh mở màn', motion: 'zoom_in', sfx: 'boom', sub: 'Mọi chuyện bắt đầu ngay lúc đó...', en: 'That is when everything changed.' },
      { cam: 'Cận mặt nhân vật chính', motion: 'pan_left', sfx: 'whoosh', sub: 'Ai dám động vào người của tôi?', en: 'Who dared touch my people?' },
      { cam: 'Qua vai đối diện', motion: 'shake', sfx: 'hit', sub: 'Cô nghĩ mình đủ tư cách nói câu đó sao?', en: 'Do you think you can say that to me?' },
      { cam: 'Trung cảnh căng thẳng', motion: 'zoom_out', sfx: 'boom', sub: 'Giá của sự kiêu ngạo này là một triệu một tháng.', en: 'The price is one million a month.' },
      { cam: 'Cận phản ứng ngỡ ngàng', motion: 'zoom_in', sfx: 'hit', sub: 'Chuyện này mới chỉ là khởi đầu thôi.', en: 'This is only the beginning.' },
      { cam: 'Toàn cảnh kết cliffhanger', motion: 'pan_right', sfx: 'boom', sub: 'Chờ xem tập tiếp theo nhé!', en: 'Wait for the next episode.' }
    ],
    action: [
      { cam: 'Góc thấp rượt đuổi', motion: 'shake', sfx: 'boom', sub: 'Đêm nay không ai rời khỏi đây.', en: 'Nobody leaves alive tonight.' },
      { cam: 'Cận ánh mắt chuẩn bị', motion: 'zoom_in', sfx: 'whoosh', sub: 'Bọn chúng đang tới rất gần!', en: 'They are getting closer!' },
      { cam: 'Toàn cảnh va chạm', motion: 'shake', sfx: 'hit', sub: 'Nhanh quá, tránh ra ngay!', en: 'Too fast! Move!' },
      { cam: 'Slow-motion phản đòn', motion: 'zoom_in', sfx: 'boom', sub: 'Ngươi chọn sai đối thủ rồi.', en: 'You picked the wrong opponent.' },
      { cam: 'Trung cảnh khói lửa', motion: 'pan_left', sfx: 'whoosh', sub: 'Tất cả mới chỉ bắt đầu.', en: 'We are just getting started.' },
      { cam: 'Cận kết thúc kịch tính', motion: 'shake', sfx: 'boom', sub: 'Đón xem phần tiếp theo!', en: 'To be continued!' }
    ],
    horror: [
      { cam: 'Toàn cảnh hành lang tối', motion: 'zoom_in', sfx: 'boom', sub: 'Đèn vừa tắt... có ai đó ở đây.', en: 'The lights just went out...' },
      { cam: 'Cận bóng người phía sau', motion: 'shake', sfx: 'whoosh', sub: 'Đừng quay đầu lại.', en: 'Do not look back.' },
      { cam: 'Góc máy nghiêng bất an', motion: 'pan_right', sfx: 'hit', sub: 'Tiếng gõ cửa vang lên lần thứ ba.', en: 'The third knock echoed.' },
      { cam: 'Cận khuôn mặt hoảng sợ', motion: 'zoom_in', sfx: 'boom', sub: 'Nó biết tên của chúng ta.', en: 'It knows our names.' },
      { cam: 'Trung cảnh cánh cửa mở', motion: 'zoom_out', sfx: 'hit', sub: 'Không kịp trốn nữa rồi.', en: 'It is too late to run.' },
      { cam: 'Màn đen rung nhẹ', motion: 'shake', sfx: 'boom', sub: 'Câu chuyện chưa kết thúc...', en: 'It is not over yet...' }
    ],
    romance: [
      { cam: 'Trung cảnh dưới mưa', motion: 'zoom_in', sfx: 'whoosh', sub: 'Em định bỏ đi thật sao?', en: 'Are you really walking away?' },
      { cam: 'Cận ánh mắt lưỡng lự', motion: 'pan_left', sfx: 'boom', sub: 'Giữa chúng ta đã quá muộn rồi.', en: 'It is too late for us.' },
      { cam: 'Toàn cảnh hai người đối diện', motion: 'zoom_out', sfx: 'whoosh', sub: 'Anh chưa bao giờ quên được em.', en: 'I never forgot you.' },
      { cam: 'Cận bàn tay nắm chặt', motion: 'zoom_in', sfx: 'hit', sub: 'Lần này đừng buông tay nữa.', en: 'Do not let go this time.' },
      { cam: 'Trung cảnh ánh đèn ấm', motion: 'pan_right', sfx: 'boom', sub: 'Ở lại với anh thêm một đêm.', en: 'Stay with me tonight.' },
      { cam: 'Góc xa kết mở', motion: 'zoom_out', sfx: 'whoosh', sub: 'Và họ lại chọn yêu nhau.', en: 'And they chose each other again.' }
    ]
  };

  const chosen = templates[style] || templates.drama;
  const shots = Array.from({ length: shotCount }, (_, i) => {
    const t = chosen[i % chosen.length];
    const speaker = characters[i % characters.length];
    const customSnippet = i === 0 && idea ? `Ý tưởng: ${idea.slice(0, 60)}` : t.cam;
    return {
      id: crypto.randomUUID(),
      orderIndex: i,
      durationSec: perShot,
      cameraType: t.cam,
      motionEffect: t.motion,
      sfx: t.sfx,
      bgColor: palette.colors[i % palette.colors.length],
      accentColor: palette.accent,
      characterIds: [speaker.id],
      speakerName: speaker.name,
      visualPrompt: `${t.cam}, ${style} vertical 9:16 cinema, ${speaker.appearance}, dramatic lighting. ${customSnippet}`,
      dialogueText: dialogueLang === 'en' ? t.en : t.sub,
      subtitleText: t.sub,
      status: 'pending',
      imagePath: null,
      clipPath: null,
      takeNumber: 1
    };
  });

  return {
    title,
    logline: idea || 'Phim ngắn AI dựng tự động.',
    characters,
    shots
  };
}
