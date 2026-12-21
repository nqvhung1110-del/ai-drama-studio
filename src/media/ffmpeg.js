import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CACHE_DIR, FONTS_DIR, BGM_DIR, SFX_DIR } from '../store.js';

const execFileAsync = promisify(execFile);

// Fontconfig (libass/drawtext) trên Windows hay lỗi "Cannot load default config file".
// Tự tạo fonts.conf trong thư mục fonts và trỏ FONTCONFIG_FILE vào đó.
const FONTCONFIG_FILE = path.join(FONTS_DIR, 'fonts.conf');

function ensureFontSetup() {
  try {
    fs.mkdirSync(FONTS_DIR, { recursive: true });
    const winFonts = process.env.WINDIR ? path.join(process.env.WINDIR, 'Fonts') : null;
    // Copy Segoe UI Bold từ Windows nếu thư mục fonts chưa có
    if (winFonts) {
      for (const f of ['segoeuib.ttf', 'segoeui.ttf']) {
        const dst = path.join(FONTS_DIR, f);
        const src = path.join(winFonts, f);
        if (!fs.existsSync(dst) && fs.existsSync(src)) fs.copyFileSync(src, dst);
      }
    }
    const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const dirs = [FONTS_DIR, winFonts].filter(Boolean).map((d) => `  <dir>${esc(d)}</dir>`).join('\n');
    const conf = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
${dirs}
  <cachedir>${esc(path.join(CACHE_DIR, 'fontconfig'))}</cachedir>
</fontconfig>
`;
    if (!fs.existsSync(FONTCONFIG_FILE) || fs.readFileSync(FONTCONFIG_FILE, 'utf8') !== conf) {
      fs.writeFileSync(FONTCONFIG_FILE, conf, 'utf8');
    }
  } catch (e) {
    console.warn('[ffmpeg] Không tạo được fonts.conf:', e.message);
  }
}
ensureFontSetup();

function ffmpegEnv() {
  return {
    ...process.env,
    TEMP: CACHE_DIR,
    TMP: CACHE_DIR,
    FONTCONFIG_FILE,
    FONTCONFIG_PATH: FONTS_DIR
  };
}

async function runFfmpeg(args, cwd) {
  try {
    await execFileAsync('ffmpeg', ['-hide_banner', ...args], {
      cwd,
      env: ffmpegEnv(),
      maxBuffer: 16 * 1024 * 1024
    });
  } catch (err) {
    const lines = (err?.stderr || '').toString().split('\n').map((l) => l.trim()).filter(Boolean);
    const errLines = lines.filter((l) => /error|invalid|no such|cannot|unable|fail/i.test(l));
    const tail = (errLines.length ? errLines : lines).slice(-6).join('\n');
    throw new Error(`FFmpeg lỗi: ${tail || err.message}`);
  }
}

export async function checkFfmpegAvailable() {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { env: ffmpegEnv() });
    const firstLine = (stdout || '').split('\n')[0] || '';
    const filterRes = await execFileAsync('ffmpeg', ['-hide_banner', '-filters'], { env: ffmpegEnv() });
    const hasLibass = /\bass\b/.test(filterRes.stdout || '');
    return { available: true, version: firstLine.trim(), hasLibass };
  } catch (err) {
    return { available: false, error: err.message, hasLibass: false };
  }
}

function getRelativeFontsDir(projectDir) {
  const rel = path.relative(projectDir, FONTS_DIR).replace(/\\/g, '/');
  return rel || '.';
}

function getFontFileArg(projectDir) {
  const rel = getRelativeFontsDir(projectDir);
  for (const name of ['segoeuib.ttf', 'segoeui.ttf']) {
    if (fs.existsSync(path.join(FONTS_DIR, name))) {
      return `fontfile=${rel}/${name}:`;
    }
  }
  return '';
}

function wrapText(text, maxCharsPerLine = 26) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (`${current} ${w}`.length <= maxCharsPerLine) {
      current = `${current} ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

function writeTempTxt(projectDir, name, content) {
  const filePath = path.join(projectDir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return name;
}

function cleanupTempFiles(projectDir, names) {
  for (const n of names) {
    const fp = path.join(projectDir, n);
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch { /* ignore */ }
    }
  }
}

function hexToFfmpegColor(hex, fallback = '0x1e293b') {
  const cleaned = String(hex || '').replace('#', '');
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `0x${cleaned}`;
  return fallback;
}

export async function generateCharacterCard({ character, projectDir, filename }) {
  const fontFile = getFontFileArg(projectDir);
  const initial = (character.name || 'N').trim().charAt(0).toUpperCase();
  const fInit = writeTempTxt(projectDir, `_txt_ci_${character.id}.txt`, initial);
  const fName = writeTempTxt(projectDir, `_txt_cn_${character.id}.txt`, character.name || 'Nhân vật');
  const fRole = writeTempTxt(projectDir, `_txt_cr_${character.id}.txt`, character.role || '');
  const accent = hexToFfmpegColor(character.color, '0x38bdf8');

  const vf = [
    `drawbox=x=0:y=0:w=512:h=16:color=${accent}:t=fill`,
    `drawbox=x=156:y=86:w=200:h=200:color=${accent}@0.22:t=fill`,
    `drawbox=x=156:y=86:w=200:h=200:color=${accent}:t=6`,
    `drawtext=${fontFile}textfile=${fInit}:fontsize=96:fontcolor=white:x=(w-text_w)/2:y=138`,
    `drawtext=${fontFile}textfile=${fName}:fontsize=40:fontcolor=white:x=(w-text_w)/2:y=334`,
    `drawtext=${fontFile}textfile=${fRole}:fontsize=26:fontcolor=0xcbd5e1:x=(w-text_w)/2:y=398`
  ].join(',');

  try {
    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=0x111827:s=512x512:d=1',
      '-vf', vf,
      '-frames:v', '1',
      filename
    ], projectDir);
  } finally {
    cleanupTempFiles(projectDir, [fInit, fName, fRole]);
  }
}

export async function generateShotImage({
  shot,
  shotIndex,
  totalShots,
  styleLabel,
  projectDir,
  filename
}) {
  const fontFile = getFontFileArg(projectDir);
  const bg = hexToFfmpegColor(shot.bgColor, '0x0f172a');
  const accent = hexToFfmpegColor(shot.accentColor, '0xf59e0b');
  const takeSuffix = shot.takeNumber > 1 ? ` · Take ${shot.takeNumber}` : '';

  const fBadge = writeTempTxt(
    projectDir,
    `_txt_sb_${shotIndex}.txt`,
    `CẢNH ${String(shotIndex + 1).padStart(2, '0')} / ${String(totalShots).padStart(2, '0')}${takeSuffix}`
  );
  const fStyle = writeTempTxt(projectDir, `_txt_ss_${shotIndex}.txt`, styleLabel || 'AI DRAMA');
  const fCam = writeTempTxt(projectDir, `_txt_sc_${shotIndex}.txt`, shot.cameraType || 'Trung cảnh');
  const fSpeaker = writeTempTxt(projectDir, `_txt_sp_${shotIndex}.txt`, (shot.speakerName || 'Nhân vật').toUpperCase());
  const fNote = writeTempTxt(
    projectDir,
    `_txt_sn_${shotIndex}.txt`,
    wrapText(`[DEMO 9:16] ${shot.cameraType} · ${shot.motionEffect} · SFX: ${shot.sfx}`, 30)
  );

  // Build layered moody cinema frame (no external images needed)
  const shift = ((shotIndex * 97 + (shot.takeNumber || 1) * 41) % 180);
  const vf = [
    // Subtle vignette / geometric cinematic backdrop layers
    `drawbox=x=0:y=0:w=1080:h=680:color=0x000000@0.28:t=fill`,
    `drawbox=x=0:y=1180:w=1080:h=740:color=0x000000@0.48:t=fill`,
    `drawbox=x=${80 + shift}:y=420:w=620:h=620:color=${accent}@0.10:t=fill`,
    `drawbox=x=${260 - Math.floor(shift / 2)}:y=520:w=560:h=720:color=0xffffff@0.04:t=fill`,
    // Stylized silhouette representing a framed actor
    `drawbox=x=405:y=560:w=270:h=270:color=0xffffff@0.12:t=fill`,
    `drawbox=x=295:y=860:w=490:h=520:color=0xffffff@0.09:t=fill`,
    // Letterbox-style corner accents & framing lines
    `drawbox=x=60:y=150:w=960:h=4:color=${accent}@0.75:t=fill`,
    `drawbox=x=60:y=150:w=4:h=160:color=${accent}@0.75:t=fill`,
    `drawbox=x=1016:y=150:w=4:h=160:color=${accent}@0.75:t=fill`,
    // Top pills & metadata
    `drawbox=x=60:y=185:w=360:h=64:color=${accent}@0.25:t=fill`,
    `drawbox=x=60:y=185:w=6:h=64:color=${accent}:t=fill`,
    `drawtext=${fontFile}textfile=${fBadge}:fontsize=32:fontcolor=white:x=88:y=200`,
    `drawtext=${fontFile}textfile=${fStyle}:fontsize=26:fontcolor=${accent}:x=w-text_w-70:y=204`,
    // Center actor badge & camera label
    `drawtext=${fontFile}textfile=${fSpeaker}:fontsize=56:fontcolor=white:x=(w-text_w)/2:y=662:shadowcolor=black@0.8:shadowx=0:shadowy=4`,
    `drawtext=${fontFile}textfile=${fCam}:fontsize=38:fontcolor=0xe2e8f0:x=(w-text_w)/2:y=945:shadowcolor=black@0.8:shadowx=0:shadowy=3`,
    `drawbox=x=380:y=1015:w=320:h=4:color=${accent}:t=fill`,
    `drawtext=${fontFile}textfile=${fNote}:fontsize=28:fontcolor=0x94a3b8:x=(w-text_w)/2:y=1055:line_spacing=12`,
    // Bottom safe-zone indicator bar (subtle)
    `drawbox=x=80:y=1420:w=920:h=2:color=0xffffff@0.15:t=fill`
  ].join(',');

  try {
    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=${bg}:s=1080x1920:d=1`,
      '-vf', vf,
      '-frames:v', '1',
      filename
    ], projectDir);
  } finally {
    cleanupTempFiles(projectDir, [fBadge, fStyle, fCam, fSpeaker, fNote]);
  }
}

export async function renderClipFromImage({
  imageName,
  outputName,
  projectDir,
  durationSec,
  motionEffect = 'zoom_in'
}) {
  const dur = Math.max(1.5, Number(durationSec) || 4);
  const frames = Math.round(dur * 30);

  if (motionEffect === 'shake') {
    const vf = `scale=1160:2062:force_original_aspect_ratio=increase,crop=1080:1920:'40+18*sin(t*30)':'71+14*cos(t*36)',setsar=1,fps=30,format=yuv420p`;
    await runFfmpeg([
      '-y',
      '-loop', '1',
      '-t', String(dur),
      '-i', imageName,
      '-f', 'lavfi',
      '-t', String(dur),
      '-i', 'anullsrc=r=48000:cl=stereo',
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-shortest',
      outputName
    ], projectDir);
    return;
  }

  let zpExpr = `z='min(zoom+0.0012,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  if (motionEffect === 'zoom_out') {
    zpExpr = `z='if(eq(on,1),1.15,max(1.0,zoom-0.0012))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  } else if (motionEffect === 'pan_left') {
    zpExpr = `z='1.12':x='(iw-iw/zoom)*(1-on/${Math.max(1, frames)})':y='ih/2-(ih/zoom/2)'`;
  } else if (motionEffect === 'pan_right') {
    zpExpr = `z='1.12':x='(iw-iw/zoom)*(on/${Math.max(1, frames)})':y='ih/2-(ih/zoom/2)'`;
  }

  const vf = `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,zoompan=${zpExpr}:d=${frames}:fps=30:s=1080x1920,setsar=1,format=yuv420p`;

  await runFfmpeg([
    '-y',
    '-i', imageName,
    '-f', 'lavfi',
    '-t', String(dur),
    '-i', 'anullsrc=r=48000:cl=stereo',
    '-vf', vf,
    '-t', String(dur),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '22',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-shortest',
    outputName
  ], projectDir);
}

async function hasAudioStream(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', filePath],
      { env: ffmpegEnv() }
    );
    return Boolean((stdout || '').trim());
  } catch {
    return false;
  }
}

async function getMediaDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { env: ffmpegEnv() }
    );
    const d = Number((stdout || '').trim());
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch {
    return 0;
  }
}

async function probeClipLuma(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', filePath, '-vf', 'select=eq(n\\,12),signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'],
      { env: ffmpegEnv(), timeout: 8000 }
    );
    const m = String(stdout || '').match(/YAVG=([\d.]+)/);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function buildColorMatchFilter(clipLuma, targetLuma) {
  if (!clipLuma || !targetLuma) return null;
  const diff = targetLuma - clipLuma;
  if (Math.abs(diff) < 12) return null;
  // Chỉnh độ sáng & gamma cực nhẹ (giới hạn ±0.07) để đồng bộ ánh sáng giữa các cảnh mà không làm bệt màu
  const brightness = Math.max(-0.07, Math.min(0.07, diff / 420));
  const gamma = Math.max(0.93, Math.min(1.07, 1 + diff / 650));
  return `eq=brightness=${brightness.toFixed(3)}:gamma=${gamma.toFixed(3)}`;
}

export async function normalizeVideoClip({ inputName, outputName, projectDir, durationSec, impactFlash = false }) {
  const dur = Math.max(1.5, Number(durationSec) || 4);
  const fullIn = path.join(projectDir, inputName);
  const withAudio = await hasAudioStream(fullIn);
  const actualDur = await getMediaDuration(fullIn);

  // Nếu clip từ Colab/I2V ngắn hơn thời lượng câu thoại:
  // - Khi đã có audio (Lip-Sync đã khớp từng chữ): TUYỆT ĐỐI KHÔNG dùng setpts giãn thời gian kẻo lệch miệng khỏi tiếng — chỉ tpad nhẹ đoạn nghỉ cuối!
  // - Khi chưa có audio (clip hành động/câm): tự giãn mượt tối đa 1.4x + tpad để xfade không cắt cụt phim.
  const filters = ['scale=1080:1920:force_original_aspect_ratio=increase', 'crop=1080:1920', 'setsar=1'];
  if (actualDur > 0.2 && actualDur < dur - 0.05) {
    if (withAudio) {
      filters.push(`tpad=stop_mode=clone:stop_duration=${(dur - actualDur + 0.1).toFixed(3)}`);
    } else {
      const ratio = dur / actualDur;
      const stretch = Math.min(1.4, ratio);
      if (stretch > 1.01) {
        filters.push(`setpts=${stretch.toFixed(4)}*PTS`);
      }
      const stretchedDur = actualDur * stretch;
      if (stretchedDur < dur - 0.02) {
        filters.push(`tpad=stop_mode=clone:stop_duration=${(dur - stretchedDur + 0.1).toFixed(3)}`);
      }
    }
  }
  // Sharpen + chỉnh màu điện ảnh nhẹ giúp clip từ Wan2.1 upscale lên 1080x1920 sắc nét hơn
  filters.push('eq=contrast=1.05:saturation=1.07', 'unsharp=5:5:0.45:3:3:0.2');
  // Lóe sáng cực ngắn (impact flash 0.09s) ở đầu cảnh hành động/va chạm để cú cắt có lực
  if (impactFlash) {
    filters.push(`eq=brightness='if(lt(t,0.09),0.22*(1-t/0.09),0)':eval=frame`);
  }
  filters.push('fps=30', 'format=yuv420p');
  const vf = filters.join(',');

  if (withAudio) {
    await runFfmpeg([
      '-y',
      '-i', inputName,
      '-t', String(dur),
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-c:a', 'aac',
      '-ar', '48000',
      '-ac', '2',
      '-b:a', '128k',
      outputName
    ], projectDir);
  } else {
    await runFfmpeg([
      '-y',
      '-i', inputName,
      '-f', 'lavfi',
      '-t', String(dur),
      '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', String(dur),
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-shortest',
      outputName
    ], projectDir);
  }
}

function formatSrtTime(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatAssTime(sec) {
  const totalCs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(totalCs / 360000);
  const m = Math.floor((totalCs % 360000) / 6000);
  const s = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text) {
  return wrapText(text, 28)
    .replace(/\\/g, '')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\n/g, '\\N');
}

function findAssetFile(dir, preferredNames = []) {
  try {
    for (const name of preferredNames) {
      for (const ext of ['.mp3', '.wav', '.m4a', '.ogg']) {
        const fp = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(fp)) return fp;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function getShotStartOffsets(shots, xfadeSec = 0) {
  const offsets = [];
  let cursor = 0;
  for (let i = 0; i < shots.length; i++) {
    const dur = Math.max(1.5, Number(shots[i].durationSec) || 4);
    offsets.push({ start: cursor, dur });
    cursor += dur - (i < shots.length - 1 ? xfadeSec : 0);
  }
  return { offsets, totalDuration: cursor };
}

function splitSubtitleBeats(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= 8) return [words.join(' ')];
  // Ưu tiên tách tại dấu phẩy / dấu chấm / chấm hỏi gần giữa câu
  const mid = Math.floor(words.length / 2);
  let splitIdx = mid;
  for (let offset = 0; offset <= 3; offset++) {
    for (const candidate of [mid - offset, mid + offset]) {
      if (candidate >= 2 && candidate <= words.length - 2 && /[,.;!?…]$/.test(words[candidate - 1])) {
        splitIdx = candidate;
        return [words.slice(0, splitIdx).join(' '), words.slice(splitIdx).join(' ')];
      }
    }
  }
  return [words.slice(0, splitIdx).join(' '), words.slice(splitIdx).join(' ')];
}

export function writeSubtitleFiles({ projectDir, shots, xfadeSec = 0, title = '' }) {
  const { offsets, totalDuration } = getShotStartOffsets(shots, xfadeSec);
  const srtLines = [];
  const assEvents = [];
  let srtIdx = 1;

  // Thẻ tên phim mở màn (vùng an toàn phía trên, 0.15s -> 1.75s)
  const cleanTitle = String(title || '').trim();
  if (cleanTitle && totalDuration >= 3) {
    assEvents.push(
      `Dialogue: 1,${formatAssTime(0.15)},${formatAssTime(Math.min(1.8, totalDuration * 0.45))},Title,,0,0,0,,{\\fad(220,280)}${escapeAssText(cleanTitle.toUpperCase())}`
    );
  }

  shots.forEach((shot, i) => {
    const { start: clipStart, dur } = offsets[i];
    const leadIn = shot.motionApplied ? 0.02 : (i === 0 ? 0.08 : Math.max(0.08, xfadeSec * 0.55));
    const start = clipStart + leadIn;
    const end = Math.max(start + 0.3, clipStart + dur - (i < shots.length - 1 ? xfadeSec * 0.4 : 0.08));

    const text = String(shot.subtitleText || shot.dialogueText || '').trim();
    if (!text || text === '...' || text === '…') return;

    const beats = splitSubtitleBeats(text);
    const totalChars = Math.max(1, beats.reduce((acc, b) => acc + b.length, 0));
    const span = Math.max(0.3, end - start);
    const speakerPrefix = shot.speakerName ? `${shot.speakerName}: ` : '';
    const animTag = '{\\fad(90,110)\\fscx93\\fscy93\\t(0,130,\\fscx100\\fscy100)}';
    const speakerTag = shot.speakerName
      ? `{\\c&H0064D8FF&\\fs42}${escapeAssText(shot.speakerName)}\\N{\\c&H00FFFFFF&\\fs66}`
      : '';

    let beatCursor = start;
    beats.forEach((beat, bIdx) => {
      const share = bIdx === beats.length - 1
        ? end - beatCursor
        : Math.max(0.35, (beat.length / totalChars) * span);
      const bStart = beatCursor;
      const bEnd = bIdx === beats.length - 1 ? end : Math.min(end, beatCursor + share);
      beatCursor = bEnd;

      srtLines.push(`${srtIdx++}\n${formatSrtTime(bStart)} --> ${formatSrtTime(bEnd)}\n${bIdx === 0 ? speakerPrefix : ''}${beat}\n`);
      assEvents.push(
        `Dialogue: 0,${formatAssTime(bStart)},${formatAssTime(bEnd)},Default,,0,0,0,,${animTag}${speakerTag}${escapeAssText(beat)}`
      );
    });
  });

  // Thẻ kết cliffhanger gọn ở góc trên (1.2s cuối phim)
  if (totalDuration >= 6) {
    assEvents.push(
      `Dialogue: 1,${formatAssTime(Math.max(0, totalDuration - 1.3))},${formatAssTime(totalDuration - 0.05)},Outro,,0,0,0,,{\\fad(200,150)}Đón xem tập tiếp theo...`
    );
  }

  const assHeader = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Segoe UI,66,&H00FFFFFF,&H0000FFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,1,6,3,2,70,70,360,1
Style: Title,Segoe UI,52,&H0064D8FF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,1,0,1,5,3,8,70,70,220,1
Style: Outro,Segoe UI,44,&H00E2E8F0,&H00FFFFFF,&H00000000,&H90000000,-1,1,0,0,100,100,0,0,1,4,2,8,70,70,220,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  // Write UTF-8 with BOM for reliable Vietnamese recognition in libass/players
  fs.writeFileSync(path.join(projectDir, 'captions.srt'), `\uFEFF${srtLines.join('\n')}`, 'utf8');
  fs.writeFileSync(
    path.join(projectDir, 'captions.ass'),
    `\uFEFF${assHeader}${assEvents.join('\n')}\n`,
    'utf8'
  );
  return { totalDuration };
}

function detectAmbientEnvironment(sceneText = '') {
  const t = String(sceneText || '').toLowerCase();
  if (/(?:rain|storm|umbrella|wet street|mưa)/i.test(t)) return 'rain';
  if (/(?:office|boardroom|conference|skyscraper|corporate|desk|văn phòng|công ty|phòng họp)/i.test(t)) return 'office';
  if (/(?:cafe|coffee|restaurant|banquet|party|hotel|lobby|bar|hall|tiệc|nhà hàng|quán)/i.test(t)) return 'cafe';
  if (/(?:street|city|road|car|traffic|night|neon|alley|phố|đường|xe)/i.test(t)) return 'city';
  if (/(?:sun|park|garden|tree|wind|rooftop|outdoor|beach|shrine|palace|mountain|gió|nắng|công viên|sân thượng|cổ trang|tông môn)/i.test(t)) return 'wind';
  return 'room';
}

function buildAmbientInputAndFilter(envType, dur, idx) {
  const realAmb = findAssetFile(SFX_DIR, [`amb_${envType}`, envType, 'amb_room']);
  if (realAmb) {
    return {
      inputArgs: ['-stream_loop', '-1', '-t', String(dur), '-i', realAmb],
      filter: `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.4, dur - 0.8)}:d=0.8,volume=0.10[amb_bed]`
    };
  }
  const fade = `afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.4, dur - 0.8)}:d=0.8`;
  if (envType === 'rain') {
    return {
      inputArgs: ['-f', 'lavfi', '-t', String(dur), '-i', `anoisesrc=d=${dur}:c=pink:r=48000:a=0.14`],
      filter: `[${idx}:a]highpass=f=420,lowpass=f=3200,tremolo=f=0.35:d=0.15,${fade},volume=0.22[amb_bed]`
    };
  }
  if (envType === 'city') {
    return {
      inputArgs: ['-f', 'lavfi', '-t', String(dur), '-i', `anoisesrc=d=${dur}:c=brown:r=48000:a=0.16`],
      filter: `[${idx}:a]lowpass=f=380,tremolo=f=0.18:d=0.22,${fade},volume=0.20[amb_bed]`
    };
  }
  if (envType === 'cafe' || envType === 'office') {
    return {
      inputArgs: ['-f', 'lavfi', '-t', String(dur), '-i', `anoisesrc=d=${dur}:c=pink:r=48000:a=0.10`],
      filter: `[${idx}:a]bandpass=f=520:width_type=h:w=620,tremolo=f=0.25:d=0.14,${fade},volume=0.18[amb_bed]`
    };
  }
  if (envType === 'wind') {
    return {
      inputArgs: ['-f', 'lavfi', '-t', String(dur), '-i', `anoisesrc=d=${dur}:c=pink:r=48000:a=0.12`],
      filter: `[${idx}:a]bandpass=f=360:width_type=h:w=420,tremolo=f=0.22:d=0.45,${fade},volume=0.20[amb_bed]`
    };
  }
  return {
    inputArgs: ['-f', 'lavfi', '-t', String(dur), '-i', `anoisesrc=d=${dur}:c=brown:r=48000:a=0.10`],
    filter: `[${idx}:a]lowpass=f=220,${fade},volume=0.14[amb_bed]`
  };
}

async function generateAudioBed({
  projectDir,
  shots,
  totalDuration,
  style = 'drama',
  bgmVolume = 0.22,
  sfxEnabled = true,
  xfadeSec = 0,
  sceneText = ''
}) {
  const dur = Math.max(2, Number(totalDuration) || 10);
  const bgmGain = Math.max(0.05, Math.min(1, Number(bgmVolume) || 0.22));
  const { offsets } = getShotStartOffsets(shots, xfadeSec);

  const inputs = [];
  const filterParts = [];
  const realBgm = findAssetFile(BGM_DIR, [style, 'default', 'bgm']);
  if (realBgm) {
    inputs.push('-stream_loop', '-1', '-t', String(dur), '-i', realBgm);
    filterParts.push(
      `[0:a]aresample=48000,aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.5, dur - 1.0)}:d=1.0,volume=${bgmGain}[bgm_raw]`
    );
  } else {
    // Fallback drone bed nhẹ nhàng hơn (không quá rè)
    inputs.push(
      '-f', 'lavfi', '-t', String(dur),
      '-i', `aevalsrc='0.14*sin(2*PI*55*t)+0.08*sin(2*PI*82.4*t)+0.05*sin(2*PI*110*t)*(0.6+0.4*sin(2*PI*0.35*t))':s=48000:c=stereo`
    );
    filterParts.push(
      `[0:a]lowpass=f=280,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.5, dur - 0.9)}:d=0.9,volume=${bgmGain}[bgm_raw]`
    );
  }

  let nextIdx = 1;
  // Lớp âm thanh môi trường tự động theo bối cảnh (-24dB: mưa, phố đêm, văn phòng/cafe, gió, phòng)
  const ambEnv = detectAmbientEnvironment(sceneText);
  const ambSpec = buildAmbientInputAndFilter(ambEnv, dur, nextIdx);
  inputs.push(...ambSpec.inputArgs);
  filterParts.push(ambSpec.filter);
  nextIdx++;

  const voiceLabels = [];
  const sfxLabels = [];

  // Voice tracks (TTS nhân vật) — clip AI đã Lip-Sync khóa 0ms drift (khớp từng khung miệng!), chỉ leadIn cho ảnh tĩnh Ken Burns
  shots.forEach((shot, i) => {
    if (!shot.voicePath) return;
    const fp = path.join(projectDir, shot.voicePath);
    if (!fs.existsSync(fp)) return;
    const leadIn = shot.motionApplied ? 0 : (i === 0 ? 0.08 : Math.max(0.08, xfadeSec * 0.55));
    const startMs = Math.max(0, Math.round((offsets[i].start + leadIn) * 1000));
    inputs.push('-i', shot.voicePath);
    filterParts.push(
      `[${nextIdx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${startMs}|${startMs}[vox${i}]`
    );
    voiceLabels.push(`[vox${i}]`);
    nextIdx++;
  });

  // SFX tracks (ưu tiên file thật trong assets/sfx, fallback synthesized)
  if (sfxEnabled) {
    shots.forEach((shot, i) => {
      const startMs = Math.max(0, Math.round(offsets[i].start * 1000));
      const realSfx = findAssetFile(SFX_DIR, [shot.sfx || 'boom', 'boom']);
      if (realSfx) {
        inputs.push('-i', realSfx);
        filterParts.push(
          `[${nextIdx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.45,adelay=${startMs}|${startMs}[sfx${i}]`
        );
      } else {
        if (shot.sfx === 'boom') {
          inputs.push(
            '-f', 'lavfi', '-t', '0.85',
            '-i', `aevalsrc='0.45*sin(2*PI*(105*exp(-4*t)+34)*t)*exp(-4.8*t)':s=48000:c=stereo`
          );
        } else if (shot.sfx === 'hit') {
          inputs.push(
            '-f', 'lavfi', '-t', '0.32',
            '-i', `anoisesrc=d=0.32:c=pink:r=48000:a=0.38`
          );
        } else {
          inputs.push(
            '-f', 'lavfi', '-t', '0.45',
            '-i', `anoisesrc=d=0.45:c=white:r=48000:a=0.18`
          );
        }
        const shape = shot.sfx === 'hit'
          ? 'lowpass=f=850,afade=t=out:st=0.04:d=0.28'
          : shot.sfx === 'whoosh'
            ? 'bandpass=f=650:width_type=h:w=500,afade=t=in:st=0:d=0.16,afade=t=out:st=0.16:d=0.29'
            : 'lowpass=f=230';
        filterParts.push(`[${nextIdx}:a]${shape},volume=0.42,adelay=${startMs}|${startMs}[sfx${i}]`);
      }
      sfxLabels.push(`[sfx${i}]`);
      nextIdx++;
    });
  }

  // Audio ducking: tự hạ nhỏ nhạc nền khi có giọng nói nhân vật
  const finalMixInputs = [];
  if (voiceLabels.length > 0) {
    filterParts.push(
      `${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:duration=longest:normalize=0,apad=whole_dur=${dur}[vox_bus]`
    );
    filterParts.push('[vox_bus]asplit=2[vox_sc][vox_out]');
    filterParts.push(
      '[bgm_raw][vox_sc]sidechaincompress=threshold=0.03:ratio=5:attack=40:release=320:makeup=1[bgm_duck]'
    );
    finalMixInputs.push('[bgm_duck]', '[amb_bed]', '[vox_out]');
  } else {
    finalMixInputs.push('[bgm_raw]', '[amb_bed]');
  }

  if (sfxLabels.length > 0) {
    finalMixInputs.push(...sfxLabels);
  }

  filterParts.push(
    `${finalMixInputs.join('')}amix=inputs=${finalMixInputs.length}:duration=first:normalize=0,alimiter=limit=0.92[aout]`
  );

  await runFfmpeg([
    '-y',
    ...inputs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[aout]',
    '-t', String(dur),
    '-c:a', 'aac',
    '-b:a', '160k',
    '_audio_bed.m4a'
  ], projectDir);
}

function getXfadeDuration(style) {
  if (style === 'action') return 0.15;   // Cắt cảnh siêu nhanh, dứt khoát theo nhịp hành động
  if (style === 'romance') return 0.32;  // Chuyển mượt lãng mạn
  if (style === 'horror') return 0.26;
  return 0.24;                           // Drama gọn gàng
}

function getXfadeTransitionForCut(style, nextShot, cutIndex = 0) {
  const sfx = String(nextShot?.sfx || '').toLowerCase();
  const motion = String(nextShot?.motionEffect || '').toLowerCase();

  if (style === 'action') {
    // Ưu tiên zoom-cut khi có va chạm/rung, xen kẽ whip-pan (slideleft/slideright/hblur) cho các pha rượt đuổi
    if (sfx === 'hit' || motion === 'shake') return 'zoomin';
    const actionCycle = ['slideleft', 'zoomin', 'slideright', 'hblur', 'smoothleft', 'smoothright'];
    return actionCycle[cutIndex % actionCycle.length];
  }
  if (style === 'romance') {
    return cutIndex % 2 === 0 ? 'fade' : 'dissolve';
  }
  if (style === 'horror') {
    const horrorCycle = ['fadeblack', 'dissolve', 'pixelize'];
    return horrorCycle[cutIndex % horrorCycle.length];
  }
  // Drama: bình thường fadeblack, nhưng gặp cảnh cao trào (hit/shake) thì cắt zoom-cut, gặp whoosh thì whip-pan
  if (sfx === 'hit' || motion === 'shake') return 'zoomin';
  if (sfx === 'whoosh') return 'smoothleft';
  return 'fadeblack';
}

export async function assembleFinalVideo({
  project,
  projectDir,
  subtitleBurnIn = true,
  bgmVolume = 0.22,
  sfxEnabled = true,
  xfadeEnabled = true
}) {
  const validShots = (project.shots || []).filter(
    (s) => s.clipPath && fs.existsSync(path.join(projectDir, s.clipPath))
  );
  if (validShots.length === 0) {
    throw new Error('Không có cảnh video nào sẵn sàng để ghép.');
  }

  const useXfade = Boolean(xfadeEnabled && validShots.length >= 2);
  const xfadeSec = useXfade ? getXfadeDuration(project.style) : 0;

  const sceneText = [
    project.sceneSetting || '',
    project.idea || '',
    project.logline || '',
    ...validShots.map((s) => `${s.visualPrompt || ''} ${s.narrativeBeat || ''}`)
  ].join(' ');
  const { totalDuration } = writeSubtitleFiles({ projectDir, shots: validShots, xfadeSec, title: project.title || '' });
  await generateAudioBed({
    projectDir,
    shots: validShots,
    totalDuration,
    style: project.style || 'drama',
    bgmVolume,
    sfxEnabled,
    xfadeSec,
    sceneText
  });

  const fontsRel = getRelativeFontsDir(projectDir);

  if (useXfade) {
    // Gộp xfade + burn-in phụ đề ASS + mux audio trong 1 lần encode duy nhất (nhanh gấp đôi, không giảm chất lượng H.264)
    const inputs = [];
    const fc = [];
    const clipDurs = [];
    // Đo độ sáng trung vị (YAVG) của từng clip để tự đồng bộ ánh sáng giữa các cảnh liên tiếp (chống nhảy màu)
    const clipLumas = [];
    for (let i = 0; i < validShots.length; i++) {
      clipLumas.push(await probeClipLuma(path.join(projectDir, validShots[i].clipPath)));
    }
    const validLumas = clipLumas.filter((v) => v > 10).sort((a, b) => a - b);
    const targetLuma = validLumas.length
      ? Math.max(75, Math.min(155, validLumas[Math.floor(validLumas.length / 2)]))
      : 0;

    for (let i = 0; i < validShots.length; i++) {
      const s = validShots[i];
      const dur = Math.max(1.5, Number(s.durationSec) || 4);
      const actualDur = await getMediaDuration(path.join(projectDir, s.clipPath));
      clipDurs.push(dur);
      inputs.push('-i', s.clipPath);
      const chain = [`[${i}:v]fps=30,setsar=1,format=yuv420p`];
      if (actualDur > 0.2 && actualDur < dur - 0.05) {
        if (s.motionApplied) {
          // Clip AI đã khớp nhép miệng với giọng nói: TUYỆT ĐỐI không kéo giãn setpts gây lệch miệng, chỉ giữ nhẹ khung cuối!
          chain.push(`tpad=stop_mode=clone:stop_duration=${(dur - actualDur + 0.1).toFixed(3)}`);
        } else {
          const stretch = Math.min(1.4, dur / actualDur);
          if (stretch > 1.01) chain.push(`setpts=${stretch.toFixed(4)}*PTS`);
          const stretched = actualDur * stretch;
          if (stretched < dur - 0.02) {
            chain.push(`tpad=stop_mode=clone:stop_duration=${(dur - stretched + 0.1).toFixed(3)}`);
          }
        }
      }
      const cmFilter = buildColorMatchFilter(clipLumas[i], targetLuma);
      if (cmFilter) chain.push(cmFilter);
      chain.push(`trim=duration=${dur},setpts=PTS-STARTPTS[v${i}]`);
      fc.push(chain.join(','));
    }
    const audioIdx = validShots.length;
    inputs.push('-i', '_audio_bed.m4a');

    let prev = '[v0]';
    let accDur = clipDurs[0];
    for (let i = 1; i < validShots.length; i++) {
      const next = `[v${i}]`;
      const isLast = i === validShots.length - 1;
      const out = isLast ? (subtitleBurnIn ? '[vxf]' : '[vout]') : `[vx${i}]`;
      const transition = getXfadeTransitionForCut(project.style, validShots[i], i - 1);
      const offset = Math.max(0.1, Number((accDur - xfadeSec).toFixed(3)));
      fc.push(`${prev}${next}xfade=transition=${transition}:duration=${xfadeSec}:offset=${offset}${out}`);
      prev = out;
      accDur = offset + clipDurs[i];
    }
    if (subtitleBurnIn) {
      fc.push(`[vxf]ass=captions.ass:fontsdir=${fontsRel}[vout]`);
    }

    await runFfmpeg([
      '-y',
      ...inputs,
      '-filter_complex', fc.join(';'),
      '-map', '[vout]',
      '-map', `${audioIdx}:a:0`,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '21',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '160k',
      '-shortest',
      '-movflags', '+faststart',
      'final.mp4'
    ], projectDir);
  } else {
    const concatText = validShots.map((s) => `file '${s.clipPath.replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(path.join(projectDir, '_concat.txt'), concatText, 'utf8');

    await runFfmpeg([
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', '_concat.txt',
      '-c', 'copy',
      '_merged.mp4'
    ], projectDir);

    const vfArgs = subtitleBurnIn
      ? ['-vf', `ass=captions.ass:fontsdir=${fontsRel}`]
      : [];

    await runFfmpeg([
      '-y',
      '-i', '_merged.mp4',
      '-i', '_audio_bed.m4a',
      '-map', '0:v:0',
      '-map', '1:a:0',
      ...vfArgs,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '21',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '160k',
      '-shortest',
      '-movflags', '+faststart',
      'final.mp4'
    ], projectDir);
  }

  cleanupTempFiles(projectDir, ['_concat.txt', '_merged.mp4', '_audio_bed.m4a']);
  return {
    outputVideo: 'final.mp4',
    outputSrt: 'captions.srt',
    totalDuration: Number(totalDuration.toFixed(1))
  };
}

function parseSrtTimeSec(ts) {
  const m = String(ts || '').trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function formatMergedSrtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(ss)},${pad3(ms === 1000 ? 999 : ms)}`;
}

function shiftSrtBlocks(srtText, offsetSec, startIndex) {
  const raw = String(srtText || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return { blocks: [], nextIndex: startIndex };
  const chunks = raw.split(/\r?\n\r?\n+/);
  const blocks = [];
  let idx = startIndex;
  for (const ch of chunks) {
    const lines = ch.split(/\r?\n/).map((l) => l.trimEnd());
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [a, b] = lines[timeLineIdx].split('-->').map((x) => x.trim());
    const tStart = parseSrtTimeSec(a) + offsetSec;
    const tEnd = parseSrtTimeSec(b) + offsetSec;
    const body = lines.slice(timeLineIdx + 1).join('\n').trim();
    if (!body) continue;
    blocks.push(`${idx}\n${formatMergedSrtTime(tStart)} --> ${formatMergedSrtTime(tEnd)}\n${body}`);
    idx++;
  }
  return { blocks, nextIndex: idx };
}

export async function mergeEpisodes({ episodes = [], outDir, outVideoName = 'final.mp4', outSrtName = 'captions.srt' }) {
  if (!Array.isArray(episodes) || episodes.length < 2) {
    throw new Error('Cần chọn ít nhất 2 tập phim đã hoàn thành để ghép.');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const valid = [];
  for (const ep of episodes) {
    if (ep?.videoPath && fs.existsSync(ep.videoPath)) {
      const dur = await getMediaDuration(ep.videoPath);
      if (dur > 0.2) valid.push({ ...ep, durationSec: dur });
    }
  }
  if (valid.length < 2) {
    throw new Error('Không đủ 2 file video hợp lệ (final.mp4) để ghép.');
  }

  const inputs = [];
  const fc = [];
  const concatRefs = [];
  const allSrtBlocks = [];
  let accSec = 0;
  let srtIdx = 1;

  const fadeSec = 0.25;
  for (let i = 0; i < valid.length; i++) {
    const ep = valid[i];
    inputs.push('-i', ep.videoPath);
    const vFilters = [
      'fps=30',
      'scale=1080:1920:force_original_aspect_ratio=decrease',
      'pad=1080:1920:(ow-iw)/2:(oh-ih)/2',
      'setsar=1',
      'format=yuv420p'
    ];
    const aFilters = [
      'aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo',
      'aresample=async=1:first_pts=0'
    ];
    if (i > 0 && ep.durationSec > fadeSec * 2.5) {
      vFilters.push(`fade=t=in:st=0:d=${fadeSec}`);
      aFilters.push(`afade=t=in:st=0:d=${fadeSec}`);
    }
    if (i < valid.length - 1 && ep.durationSec > fadeSec * 2.5) {
      const fadeOutStart = Math.max(0, Number((ep.durationSec - fadeSec).toFixed(3)));
      vFilters.push(`fade=t=out:st=${fadeOutStart}:d=${fadeSec}`);
      aFilters.push(`afade=t=out:st=${fadeOutStart}:d=${fadeSec}`);
    }
    fc.push(`[${i}:v]${vFilters.join(',')}[v${i}]`);
    fc.push(`[${i}:a]${aFilters.join(',')}[a${i}]`);
    concatRefs.push(`[v${i}][a${i}]`);

    if (ep.srtPath && fs.existsSync(ep.srtPath)) {
      const shifted = shiftSrtBlocks(fs.readFileSync(ep.srtPath, 'utf8'), accSec, srtIdx);
      allSrtBlocks.push(...shifted.blocks);
      srtIdx = shifted.nextIndex;
    }
    accSec += ep.durationSec;
  }

  fc.push(`${concatRefs.join('')}concat=n=${valid.length}:v=1:a=1[vout][aout]`);
  await runFfmpeg([
    '-y',
    ...inputs,
    '-filter_complex', fc.join(';'),
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '160k',
    '-movflags', '+faststart',
    outVideoName
  ], outDir);

  fs.writeFileSync(path.join(outDir, outSrtName), allSrtBlocks.join('\n\n') + (allSrtBlocks.length ? '\n' : ''), 'utf8');
  return {
    outputVideo: outVideoName,
    outputSrt: outSrtName,
    totalDuration: Number(accSec.toFixed(1))
  };
}
