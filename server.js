import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ROOT_DIR,
  STORAGE_DIR,
  CACHE_DIR,
  BGM_DIR,
  SFX_DIR,
  CAST_DIR,
  listProjects,
  getProject,
  saveProject,
  deleteProject,
  getPublicSettings,
  saveSettings,
  getSettings,
  listCastLibrary,
  addCastLibraryEntry,
  deleteCastLibraryEntry
} from './src/store.js';
import { checkFfmpegAvailable, normalizeVideoClip, mergeEpisodes } from './src/media/ffmpeg.js';
import { checkComfyuiHealth, checkForgeHealth, renderForgeTestImage } from './src/adapters/media.js';
import { checkMotionServerHealth, pickShotMotionMode, buildMotionPrompt, resolveMotionPreset } from './src/adapters/lipsync.js';
import { translateShotDirectionVi, normalizeStoryboard } from './src/adapters/llm.js';
import { bridgeStatus, pollJob, pingBridge, completeJob, failJob } from './src/adapters/bridge.js';
import { startAutoPilot, startResumeProject, startRerollShot, startReassemble, startAnimateExistingProject, startAnimateSingleShot, isProjectRunning } from './src/pipeline.js';

const execFileAsync = promisify(execFile);

async function createZipFromDir(srcDir, zipPath) {
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  const ps = 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:ZIP_SRC, $env:ZIP_DST)';
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], {
    env: { ...process.env, ZIP_SRC: srcDir, ZIP_DST: zipPath },
    timeout: 30000
  });
}

async function extractZipToDir(zipPath, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const ps = 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ZIP_SRC, $env:ZIP_DST)';
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], {
    env: { ...process.env, ZIP_SRC: zipPath, ZIP_DST: dstDir },
    timeout: 30000
  });
}

process.env.TEMP = CACHE_DIR;
process.env.TMP = CACHE_DIR;

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT) || 3456;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.srt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true'
  });
  res.end(body);
}

function splitLongChapter(text, maxPartChars = 3800) {
  const clean = String(text || '').trim();
  if (!clean) return [''];
  if (clean.length <= maxPartChars + 400) return [clean];
  const paragraphs = clean.split(/\r?\n+/).map((p) => p.trim()).filter(Boolean);
  const parts = [];
  let current = '';
  for (const para of paragraphs) {
    if (current && current.length + para.length + 2 > maxPartChars) {
      parts.push(current.trim());
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current.trim()) parts.push(current.trim());
  // Gộp đoạn đuôi quá ngắn (< 800 ký tự) vào phần liền trước để tránh 1 phần cụt lủn
  if (parts.length > 1 && parts[parts.length - 1].length < 800) {
    parts[parts.length - 2] = `${parts[parts.length - 2]}\n\n${parts.pop()}`;
  }
  return parts;
}

function buildStoryTurnImportIdea({ session = {}, turn = {}, encyclopedia = [], partIndex = 0 }) {
  const rawNarrative = String(turn?.narrative || turn?.content || turn?.text || '').trim();
  const cleanNarrative = rawNarrative.replace(/\*\*([^*]+)\*\*/g, '$1').trim();
  const allParts = splitLongChapter(cleanNarrative, 3800);
  const totalParts = allParts.length;
  const safePartIdx = Math.max(0, Math.min(totalParts - 1, Number(partIndex) || 0));
  const excerpt = allParts[safePartIdx] || cleanNarrative;

  const firstLine = cleanNarrative.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const baseTitle = /^chương\s+\d+/i.test(firstLine)
    ? firstLine.slice(0, 52)
    : (session?.customTitle ? `${session.customTitle} - Lượt ${turn?.chapterNumber || turn?.turnIndex || 1}` : `Chương ${turn?.chapterNumber || 1}`);
  const chapterTitle = totalParts > 1 ? `${baseTitle} (${safePartIdx + 1}/${totalParts})` : baseTitle;

  const narrLower = excerpt.toLowerCase();
  const allEntries = Array.isArray(encyclopedia) ? encyclopedia : [];
  // Chọn nhân vật chính + các NPC & địa danh có xuất hiện trong phần chương này
  const mainChars = allEntries.filter((e) => String(e?.type || '').toUpperCase() === 'MAIN');
  const mentioned = allEntries.filter((e) => {
    const nm = String(e?.name || '').trim().toLowerCase();
    if (!nm || nm.length < 2) return false;
    return String(e?.type || '').toUpperCase() !== 'MAIN' && narrLower.includes(nm);
  });
  const pickedProfiles = [...mainChars, ...mentioned].slice(0, 8);
  const profileLines = pickedProfiles.map((e) => {
    const meta = [e.type, e.gender, e.age, e.affiliation].filter(Boolean).join(' · ');
    const desc = String(e.description || e.status || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    return `- ${e.name}${meta ? ` (${meta})` : ''}: ${desc}`;
  });

  const genreRaw = String(session?.genre || '');
  const style = /(?:võ hiệp|hành động|tu tiên|tiên hiệp|chiến đấu|kiếm hiệp)/i.test(genreRaw)
    ? 'action'
    : /(?:kinh dị|kỳ dị|ma quái|linh dị)/i.test(genreRaw)
      ? 'horror'
      : /(?:lãng mạn|ngôn tình)/i.test(genreRaw)
        ? 'romance'
        : 'drama';

  const partNotice = totalParts > 1
    ? `LƯU Ý PHÂN HỒI: Đây là Phần ${safePartIdx + 1}/${totalParts} được tách mạch lạc từ 1 chương dài. Hãy chuyển thể trọn vẹn phần này và khép lại tại điểm cao trào tự nhiên để nối tiếp sang phần sau.`
    : '';
  const parts = [
    `[CHUYỂN THỂ TỪ CHƯƠNG TRUYỆN: ${chapterTitle}]`,
    partNotice,
    session?.genre ? `Thể loại gốc: ${session.genre}` : '',
    session?.worldSettings ? `Bối cảnh thế giới: ${String(session.worldSettings).slice(0, 450)}` : '',
    profileLines.length > 0 ? `HỒ SƠ NHÂN VẬT & BỐI CẢNH TỪ WIKI (BẮT BUỘC GIỮ ĐÚNG TÊN, NGOẠI HÌNH & TRANG PHỤC):\n${profileLines.join('\n')}` : '',
    `QUY TẮC CHUYỂN THỂ: Chuyển thể mạch truyện sau thành kịch bản phim 9:16 điện ảnh (chỉ tập trung hành động, đối thoại, ánh mắt, bối cảnh & NPC sống động). Giữ thoại trong ngoặc 「...」 làm lời thoại nói có Lip-Sync; nội tâm trong 『...』 chuyển thành cảnh cận ánh mắt không thoại (isSilent: true) hoặc diễn bằng hành động.`,
    `NỘI DUNG PHẦN CHƯƠNG TRUYỆN:\n${excerpt}`
  ].filter(Boolean);

  return {
    title: chapterTitle.length > 48 ? `${chapterTitle.slice(0, 48).trim()}...` : chapterTitle,
    style,
    partIndex: safePartIdx,
    totalParts,
    idea: parts.join('\n\n')
  };
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        const err = new Error('Dữ liệu gửi lên quá lớn.');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('JSON không hợp lệ.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function readRawBuffer(req, maxBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        const err = new Error('File video tải lên quá lớn (tối đa 60 MB).');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function safeJoin(baseDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath).replace(/^[/\\]+/, '');
  } catch {
    return null;
  }
  const resolved = path.resolve(baseDir, decoded);
  const baseResolved = path.resolve(baseDir);
  if (!resolved.startsWith(baseResolved + path.sep) && resolved !== baseResolved) {
    return null;
  }
  return resolved;
}

function pipeFile(res, filePath, opts) {
  const stream = fs.createReadStream(filePath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Lỗi đọc file.' });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function serveFileWithRange(req, res, filePath, downloadName = null) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendJson(res, 404, { error: 'Không tìm thấy file.' });
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const baseHeaders = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes' };
  if (downloadName) {
    baseHeaders['Content-Disposition'] = `attachment; filename="${downloadName}"`;
  }

  const range = req.headers.range;
  if (range && ext === '.mp4') {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1
        });
        pipeFile(res, filePath, { start, end });
        return;
      }
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
  pipeFile(res, filePath);
}

function enrichProject(p) {
  if (!p) return null;
  const ver = encodeURIComponent(p.updatedAt || '');
  return {
    ...p,
    isRunning: isProjectRunning(p.id),
    outputVideoUrl: p.outputVideo ? `/media/${p.id}/${p.outputVideo}?v=${ver}` : null,
    outputSrtUrl: p.outputSrt ? `/media/${p.id}/${p.outputSrt}?v=${ver}` : null,
    characters: (p.characters || []).map((c) => ({
      ...c,
      avatarUrl: c.avatarPath ? `/media/${p.id}/${c.avatarPath}?v=${ver}` : null
    })),
    shots: (p.shots || []).map((s) => ({
      ...s,
      imageUrl: s.imagePath ? `/media/${p.id}/${s.imagePath}?v=${ver}` : null,
      clipUrl: s.clipPath ? `/media/${p.id}/${s.clipPath}?v=${ver}` : null,
      voiceUrl: s.voicePath ? `/media/${p.id}/${s.voicePath}?v=${ver}` : null
    }))
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    // CORS preflight cho kết nối 1-chạm từ App Viết Truyện (localhost khác cổng)
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Private-Network': 'true'
      });
      res.end();
      return;
    }

    // Bridge với userscript Tampermonkey (AI Studio)
    if (pathname === '/bridge/poll' && method === 'GET') return sendJson(res, 200, pollJob());
    if (pathname === '/bridge/ping' && method === 'GET') {
      const paused = urlObj.searchParams.get('paused') === '1';
      return sendJson(res, 200, pingBridge({ paused }));
    }
    if (pathname === '/bridge/done' && method === 'POST') {
      return sendJson(res, 200, { ok: completeJob(await readBody(req, 30 * 1024 * 1024)) });
    }
    if (pathname === '/bridge/error' && method === 'POST') {
      return sendJson(res, 200, { ok: failJob(await readBody(req)) });
    }
    if (pathname === '/api/bridge/status' && method === 'GET') return sendJson(res, 200, bridgeStatus());

    // Health
    if (pathname === '/api/health' && method === 'GET') {
      const ffmpeg = await checkFfmpegAvailable();
      const settings = getSettings();
      return sendJson(res, 200, {
        ok: true,
        rootDir: ROOT_DIR,
        ffmpeg,
        mode: settings.mode
      });
    }

    // Settings
    if (pathname === '/api/settings' && method === 'GET') {
      return sendJson(res, 200, getPublicSettings());
    }
    if (pathname === '/api/settings' && method === 'PUT') {
      const body = await readBody(req);
      return sendJson(res, 200, saveSettings(body));
    }
    if (pathname === '/api/forge/ping' && method === 'GET') {
      const settings = getSettings();
      const target = urlObj.searchParams.get('url') || settings.forgeUrl;
      return sendJson(res, 200, await checkForgeHealth(target));
    }
    if (pathname === '/api/forge/test-render' && method === 'POST') {
      const body = await readBody(req);
      const merged = { ...getSettings(), ...(body || {}) };
      const result = await renderForgeTestImage(merged);
      return sendJson(res, 200, result);
    }
    if (pathname === '/api/comfyui/ping' && method === 'GET') {
      const settings = getSettings();
      const target = urlObj.searchParams.get('url') || settings.comfyuiUrl;
      return sendJson(res, 200, await checkComfyuiHealth(target));
    }
    if (pathname === '/api/motion/ping' && method === 'GET') {
      const settings = getSettings();
      const target = urlObj.searchParams.get('url') || settings.motionServerUrl;
      return sendJson(res, 200, await checkMotionServerHealth(target));
    }

    // Audio assets (BGM / SFX) management
    if (pathname === '/api/assets/audio' && method === 'GET') {
      const listAudio = (dir) => {
        try {
          return fs.readdirSync(dir).filter((f) => /\.(mp3|wav|m4a|ogg)$/i.test(f)).sort();
        } catch { return []; }
      };
      return sendJson(res, 200, { bgm: listAudio(BGM_DIR), sfx: listAudio(SFX_DIR) });
    }
    if (pathname === '/api/assets/audio' && method === 'POST') {
      const kind = urlObj.searchParams.get('kind') === 'sfx' ? 'sfx' : 'bgm';
      const allowedNames = kind === 'sfx'
        ? ['boom', 'hit', 'whoosh']
        : ['drama', 'action', 'horror', 'romance', 'default'];
      const slot = String(urlObj.searchParams.get('name') || '').toLowerCase();
      if (!allowedNames.includes(slot)) {
        return sendJson(res, 400, { error: `Tên slot âm thanh không hợp lệ (${allowedNames.join(', ')}).` });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const ext = ct.includes('wav') ? '.wav' : ct.includes('ogg') ? '.ogg' : ct.includes('mp4') || ct.includes('m4a') ? '.m4a' : '.mp3';
      const rawBuf = await readRawBuffer(req, 15 * 1024 * 1024);
      if (!rawBuf || rawBuf.length < 256) {
        return sendJson(res, 400, { error: 'File âm thanh không hợp lệ hoặc bị rỗng.' });
      }
      const targetDir = kind === 'sfx' ? SFX_DIR : BGM_DIR;
      fs.mkdirSync(targetDir, { recursive: true });
      for (const oldExt of ['.mp3', '.wav', '.m4a', '.ogg']) {
        const oldFp = path.join(targetDir, `${slot}${oldExt}`);
        if (fs.existsSync(oldFp)) {
          try { fs.unlinkSync(oldFp); } catch { /* ignore */ }
        }
      }
      const savedName = `${slot}${ext}`;
      fs.writeFileSync(path.join(targetDir, savedName), rawBuf);
      return sendJson(res, 200, { ok: true, kind, file: savedName });
    }

    // Import 1 chapter/turn directly from Story Writing App (or uploaded _Save.json)
    if (pathname === '/api/import-story-turn' && method === 'POST') {
      const body = await readBody(req, 12 * 1024 * 1024);
      const turn = body?.turn || {};
      const narrative = String(turn?.narrative || turn?.content || turn?.text || '').trim();
      if (!narrative) {
        return sendJson(res, 400, { error: 'Chương truyện trống, không có nội dung để chuyển thành video.' });
      }
      const settings = getSettings();
      const built = buildStoryTurnImportIdea({
        session: body?.session || {},
        turn,
        encyclopedia: body?.encyclopedia || [],
        partIndex: Number(body?.partIndex) || 0
      });
      const duration = [0, 15, 20, 30, 45, 60, 90].includes(Number(body?.duration))
        ? Number(body.duration)
        : 0; // Mặc định Tự do (Mở rộng 10-18 cảnh) để giữ trọn chi tiết chương truyện!
      const style = ['drama', 'action', 'horror', 'romance'].includes(body?.style) ? body.style : built.style;
      const mode = ['mock', 'api', 'comfyui'].includes(body?.mode) ? body.mode : (settings.mode === 'mock' ? 'api' : settings.mode);
      const visualPreset = ['donghua', 'kdrama', 'anime', 'custom'].includes(String(body?.visualPreset || '').toLowerCase())
        ? String(body.visualPreset).toLowerCase()
        : (settings.stylePreset || 'donghua');

      const newId = crypto.randomUUID();
      let lockedChars = [];
      let inheritedSeed = undefined;
      let previousLogline = '';
      if (body?.parentProjectId) {
        const parentProj = getProject(String(body.parentProjectId));
        if (parentProj && Array.isArray(parentProj.characters) && parentProj.characters.length > 0) {
          const prevDir = path.join(STORAGE_DIR, parentProj.id);
          const nextDir = path.join(STORAGE_DIR, newId);
          fs.mkdirSync(nextDir, { recursive: true });
          lockedChars = parentProj.characters.map((c) => {
            let avatarPath = null;
            if (c.avatarPath && fs.existsSync(path.join(prevDir, c.avatarPath))) {
              fs.copyFileSync(path.join(prevDir, c.avatarPath), path.join(nextDir, c.avatarPath));
              avatarPath = c.avatarPath;
            }
            return { ...c, avatarPath };
          });
          if (Number.isInteger(parentProj.baseSeed)) inheritedSeed = parentProj.baseSeed;
          previousLogline = parentProj.logline || '';
        }
      }

      const project = saveProject({
        id: newId,
        title: built.title,
        idea: built.idea,
        style,
        visualPreset,
        duration,
        dialogueLang: body?.dialogueLang === 'en' ? 'en' : 'vi',
        mode,
        ...(inheritedSeed ? { baseSeed: inheritedSeed } : {}),
        ...(lockedChars.length > 0 ? { lockedCharacters: lockedChars, previousLogline } : {}),
        status: 'queued',
        error: null,
        characters: lockedChars,
        shots: [],
        outputVideo: null,
        outputSrt: null,
        actualDuration: 0,
        progress: {
          step: 1,
          label: built.totalParts > 1
            ? `Đang chuyển thể Phần ${built.partIndex + 1}/${built.totalParts} của chương truyện...`
            : 'Đang chuyển thể chương truyện thành kịch bản phim...',
          detail: lockedChars.length > 0
            ? 'Giữ nguyên dàn nhân vật & ảnh mặt gốc từ phần trước'
            : 'Đọc hồ sơ nhân vật & bối cảnh từ Wiki truyện',
          percent: 8
        }
      });

      startAutoPilot(project.id);
      return sendJson(res, 201, {
        ok: true,
        partIndex: built.partIndex,
        totalParts: built.totalParts,
        project: enrichProject(project),
        studioUrl: `http://localhost:${PORT}/?project=${encodeURIComponent(project.id)}`
      });
    }

    // Import pre-built storyboard JSON directly from Story Writing App (nhập-vai-11.2) — skips Step 1 LLM completely!
    if (pathname === '/api/import-storyboard' && method === 'POST') {
      const body = await readBody(req, 12 * 1024 * 1024);
      const rawSb = body?.storyboard;
      if (!rawSb || typeof rawSb !== 'object' || !Array.isArray(rawSb.shots) || rawSb.shots.length === 0) {
        return sendJson(res, 400, { error: 'Thiếu dữ liệu storyboard hợp lệ (cần mảng shots không rỗng).' });
      }
      const settings = getSettings();
      const duration = [0, 15, 20, 30, 45, 60, 90].includes(Number(body?.duration)) ? Number(body.duration) : 0;
      const style = ['drama', 'action', 'horror', 'romance'].includes(body?.style) ? body.style : 'drama';
      const dialogueLang = body?.dialogueLang === 'en' ? 'en' : 'vi';
      const mode = ['mock', 'api', 'comfyui'].includes(body?.mode)
        ? body.mode
        : (settings.mode === 'mock' ? 'api' : settings.mode);
      const visualPreset = ['donghua', 'kdrama', 'anime', 'custom'].includes(String(body?.visualPreset || '').toLowerCase())
        ? String(body.visualPreset).toLowerCase()
        : (settings.stylePreset || 'donghua');
      const partIndex = Number.isInteger(Number(body?.partIndex)) ? Number(body.partIndex) : 0;
      const totalParts = Math.max(1, Number(body?.totalParts) || 1);
      const ideaText = String(body?.idea || rawSb.logline || rawSb.title || 'Kịch bản nhập từ Web Viết Truyện').trim();

      const newId = crypto.randomUUID();
      let lockedChars = [];
      let inheritedSeed = undefined;
      let previousLogline = '';
      if (body?.parentProjectId) {
        const parentProj = getProject(String(body.parentProjectId));
        if (parentProj && Array.isArray(parentProj.characters) && parentProj.characters.length > 0) {
          const prevDir = path.join(STORAGE_DIR, parentProj.id);
          const nextDir = path.join(STORAGE_DIR, newId);
          fs.mkdirSync(nextDir, { recursive: true });
          lockedChars = parentProj.characters.map((c) => {
            let avatarPath = null;
            if (c.avatarPath && fs.existsSync(path.join(prevDir, c.avatarPath))) {
              fs.copyFileSync(path.join(prevDir, c.avatarPath), path.join(nextDir, c.avatarPath));
              avatarPath = c.avatarPath;
            }
            return { ...c, avatarPath };
          });
          if (Number.isInteger(parentProj.baseSeed)) inheritedSeed = parentProj.baseSeed;
          previousLogline = parentProj.logline || '';
        }
      }

      const normalized = normalizeStoryboard(rawSb, {
        idea: ideaText,
        style,
        duration,
        dialogueLang,
        lockedCharacters: lockedChars
      });

      // Preserve inherited avatarPath on locked characters
      const finalChars = normalized.characters.map((c, idx) => ({
        ...c,
        avatarPath: (lockedChars[idx] && lockedChars[idx].avatarPath) || c.avatarPath || null
      }));

      const rawTitle = String(body?.title || normalized.title || 'Tập phim mới').trim();
      const finalTitle = totalParts > 1 && !rawTitle.includes(`Phần ${partIndex + 1}`)
        ? `${rawTitle} (Phần ${partIndex + 1}/${totalParts})`
        : rawTitle;

      const reviewFirst = body?.reviewBeforeRender !== undefined
        ? Boolean(body.reviewBeforeRender)
        : Boolean(settings.reviewScriptFirst);

      const baseSeed = inheritedSeed || (100000000 + Math.floor(Math.random() * 1900000000));

      const project = saveProject({
        id: newId,
        title: finalTitle,
        logline: normalized.logline || '',
        idea: ideaText,
        style,
        visualPreset,
        duration,
        dialogueLang,
        mode,
        baseSeed,
        ...(lockedChars.length > 0 ? { lockedCharacters: lockedChars, previousLogline } : {}),
        status: reviewFirst && mode !== 'mock' ? 'review_script' : 'queued',
        error: null,
        characters: finalChars,
        shots: normalized.shots,
        outputVideo: null,
        outputSrt: null,
        actualDuration: 0,
        progress: reviewFirst && mode !== 'mock'
          ? {
              step: 1,
              label: totalParts > 1
                ? `Đã nhận kịch bản Phần ${partIndex + 1}/${totalParts} từ Nhập Vai — Chờ duyệt`
                : 'Đã nhận kịch bản từ Nhập Vai — Chờ duyệt',
              detail: `${normalized.shots.length} cảnh · ${finalChars.length} nhân vật. Xem/sửa thoại rồi bấm "Duyệt xong → Vẽ & Dựng phim"`,
              percent: 28
            }
          : {
              step: 2,
              label: 'Đã nhận kịch bản từ Nhập Vai — Bắt đầu vẽ ảnh...',
              detail: `${normalized.shots.length} cảnh · Bỏ qua bước gọi AI viết kịch bản`,
              percent: 28
            }
      });

      if (!(reviewFirst && mode !== 'mock')) {
        startResumeProject(project.id);
      }

      return sendJson(res, 201, {
        ok: true,
        projectId: project.id,
        partIndex,
        totalParts,
        shotCount: project.shots.length,
        characters: project.characters,
        project: enrichProject(project),
        studioUrl: `http://localhost:${PORT}/?project=${encodeURIComponent(project.id)}`
      });
    }

    // Merge multiple completed episodes (final.mp4 + captions.srt) into one long movie
    if (pathname === '/api/projects/merge' && method === 'POST') {
      const body = await readBody(req);
      const ids = Array.isArray(body?.projectIds) ? body.projectIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
      if (ids.length < 2) {
        return sendJson(res, 400, { error: 'Hãy chọn ít nhất 2 tập phim đã hoàn thành để ghép.' });
      }
      const sourceProjects = ids.map((pid) => getProject(pid)).filter(Boolean);
      const episodes = sourceProjects
        .filter((p) => p.outputVideo)
        .map((p) => ({
          id: p.id,
          title: p.title,
          videoPath: path.join(STORAGE_DIR, p.id, p.outputVideo),
          srtPath: p.outputSrt ? path.join(STORAGE_DIR, p.id, p.outputSrt) : null
        }));
      if (episodes.length < 2) {
        return sendJson(res, 400, { error: 'Cần ít nhất 2 tập đã có video thành phẩm (final.mp4) để ghép.' });
      }
      const newId = crypto.randomUUID();
      const outDir = path.join(STORAGE_DIR, newId);
      const merged = await mergeEpisodes({ episodes, outDir });
      const first = sourceProjects[0];
      const mergedTitle = String(body?.title || '').trim() ||
        `${String(first.title || 'Phim ngắn').replace(/\s*\((?:Tập \d+|\d+\/\d+)\)$/i, '')} (Bản đầy đủ ${episodes.length} tập)`;
      const project = saveProject({
        id: newId,
        title: mergedTitle.slice(0, 64),
        idea: `Ghép liền mạch ${episodes.length} tập: ${episodes.map((e) => e.title).join(' → ')}`,
        logline: `Phim đầy đủ ghép từ ${episodes.length} tập (${merged.totalDuration}s)`,
        style: first.style || 'drama',
        visualPreset: first.visualPreset || first.visualProfilePreset || 'donghua',
        visualProfileLabel: first.visualProfileLabel || '',
        duration: Math.round(merged.totalDuration),
        actualDuration: merged.totalDuration,
        dialogueLang: first.dialogueLang || 'vi',
        mode: first.mode || 'api',
        isMergedEpisode: true,
        mergedFromIds: episodes.map((e) => e.id),
        status: 'completed',
        error: null,
        characters: [],
        shots: [],
        outputVideo: merged.outputVideo,
        outputSrt: merged.outputSrt,
        progress: { step: 3, label: 'Hoàn tất ghép phim dài!', detail: `Đã nối ${episodes.length} tập (${merged.totalDuration}s) kèm phụ đề .srt`, percent: 100 }
      });
      return sendJson(res, 201, enrichProject(project));
    }

    // Opt-in Cast Library (Kho mặt dùng chung — CHỈ áp dụng khi người dùng chủ động chọn!)
    if (pathname === '/api/cast-library' && method === 'GET') {
      const items = listCastLibrary().map((it) => ({
        ...it,
        imageUrl: `/cast-assets/${encodeURIComponent(it.fileName)}`
      }));
      return sendJson(res, 200, { items });
    }
    if (pathname === '/api/cast-library/upload' && method === 'POST') {
      const name = String(urlObj.searchParams.get('name') || 'Nhân vật mẫu').trim();
      const gender = urlObj.searchParams.get('gender') === 'male' ? 'male' : 'female';
      const styleTag = String(urlObj.searchParams.get('styleTag') || '3D Trung Quốc').trim();
      const rawBuf = await readRawBuffer(req, 10 * 1024 * 1024);
      if (!rawBuf || rawBuf.length < 256) {
        return sendJson(res, 400, { error: 'File ảnh không hợp lệ hoặc bị rỗng.' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const ext = ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : ct.includes('webp') ? '.webp' : '.png';
      const fileName = `cast_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.mkdirSync(CAST_DIR, { recursive: true });
      fs.writeFileSync(path.join(CAST_DIR, fileName), rawBuf);
      const entry = addCastLibraryEntry({ name, gender, styleTag, fileName });
      return sendJson(res, 201, { ...entry, imageUrl: `/cast-assets/${encodeURIComponent(entry.fileName)}` });
    }
    if (pathname === '/api/cast-library/from-character' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(String(body?.projectId || ''));
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      const ch = (p.characters || []).find((c) => c.id === body?.charId);
      if (!ch || !ch.avatarPath) return sendJson(res, 400, { error: 'Nhân vật này chưa có ảnh mặt để lưu vào kho.' });
      const srcPath = path.join(STORAGE_DIR, p.id, ch.avatarPath);
      if (!fs.existsSync(srcPath)) return sendJson(res, 404, { error: 'Không tìm thấy file ảnh nhân vật.' });
      const ext = path.extname(ch.avatarPath) || '.png';
      const fileName = `cast_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.mkdirSync(CAST_DIR, { recursive: true });
      fs.copyFileSync(srcPath, path.join(CAST_DIR, fileName));
      const entry = addCastLibraryEntry({
        name: String(body?.name || ch.name || 'Nhân vật mẫu').trim(),
        gender: body?.gender || ch.gender || 'female',
        styleTag: String(body?.styleTag || p.visualProfileLabel || '3D Trung Quốc').trim(),
        fileName
      });
      return sendJson(res, 201, { ...entry, imageUrl: `/cast-assets/${encodeURIComponent(entry.fileName)}` });
    }
    const castDelMatch = pathname.match(/^\/api\/cast-library\/([^/]+)$/);
    if (castDelMatch && method === 'DELETE') {
      const ok = deleteCastLibraryEntry(castDelMatch[1]);
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // Projects CRUD
    if (pathname === '/api/projects' && method === 'GET') {
      return sendJson(res, 200, { projects: listProjects().map(enrichProject) });
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readBody(req);
      const idea = String(body.idea || '').trim();
      if (!idea) return sendJson(res, 400, { error: 'Vui lòng nhập ý tưởng phim.' });
      const settings = getSettings();
      const duration = [0, 15, 20, 30, 45, 60, 90].includes(Number(body.duration))
        ? Number(body.duration)
        : settings.defaultDuration;
      const style = ['drama', 'action', 'horror', 'romance'].includes(body.style)
        ? body.style
        : settings.defaultStyle;
      const dialogueLang = ['vi', 'en'].includes(body.dialogueLang)
        ? body.dialogueLang
        : settings.defaultDialogueLang;
      const mode = ['mock', 'api', 'comfyui'].includes(body.mode)
        ? body.mode
        : settings.mode;
      const visualPreset = ['donghua', 'kdrama', 'anime', 'custom'].includes(String(body.visualPreset || '').toLowerCase())
        ? String(body.visualPreset).toLowerCase()
        : (settings.stylePreset || 'donghua');

      const project = saveProject({
        id: crypto.randomUUID(),
        title: idea.length > 42 ? `${idea.slice(0, 42).trim()}...` : idea,
        idea,
        style,
        visualPreset,
        duration,
        dialogueLang,
        mode,
        status: 'queued',
        error: null,
        characters: [],
        shots: [],
        outputVideo: null,
        outputSrt: null,
        actualDuration: 0,
        progress: { step: 1, label: 'Đang khởi tạo...', detail: 'Chuẩn bị chạy Auto-Pilot', percent: 5 }
      });

      startAutoPilot(project.id);
      return sendJson(res, 201, enrichProject(project));
    }

    // Single project routes
    const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projMatch) {
      const id = projMatch[1];
      if (method === 'GET') {
        const p = getProject(id);
        if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
        return sendJson(res, 200, enrichProject(p));
      }
      if (method === 'DELETE') {
        const ok = deleteProject(id);
        if (!ok) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
        return sendJson(res, 200, { ok: true });
      }
    }

    // Add a new shot (insert after afterShotId or append at end) — supports Vietnamese direction auto-translation
    const shotAddMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots$/);
    if (shotAddMatch && method === 'POST') {
      const id = shotAddMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ hoàn tất rồi thêm cảnh.' });
      const body = await readBody(req);
      const settings = getSettings();
      const shots = [...(p.shots || [])];
      const afterIdx = body.afterShotId ? shots.findIndex((s) => s.id === body.afterShotId) : shots.length - 1;
      const insertAt = afterIdx >= 0 ? afterIdx + 1 : shots.length;
      const refShot = shots[Math.max(0, Math.min(shots.length - 1, afterIdx >= 0 ? afterIdx : shots.length - 1))] || {};
      const firstChar = (p.characters || [])[0];
      const visualNoteVi = String(body.visualNoteVi || 'Cận cảnh phản ứng ánh mắt nhân vật trong cùng bối cảnh, hậu cảnh mờ sâu có đèn và NPC').trim();
      const motionNoteVi = String(body.motionNoteVi || 'Lúc đầu ánh mắt khựng lại, sau đó chớp mắt chậm và khẽ thay đổi nét mặt tự nhiên, tóc lay nhẹ').trim();
      const dlgText = String(body.subtitleText || body.dialogueText || '').trim();
      const isSilent = !dlgText;
      const translated = await translateShotDirectionVi({
        visualNoteVi,
        motionNoteVi,
        shot: {
          characterIds: refShot.characterIds || (firstChar ? [firstChar.id] : []),
          speakerPosition: body.speakerPosition || refShot.speakerPosition || 'center',
          emotion: body.emotion || 'calm',
          cameraType: body.cameraType || 'Cận cảnh'
        },
        project: p,
        settings
      });
      const newShot = {
        id: crypto.randomUUID(),
        orderIndex: insertAt,
        durationSec: Number.isFinite(Number(body.durationSec)) ? Math.max(1.5, Math.min(10, Number(body.durationSec))) : 3.5,
        cameraType: String(body.cameraType || 'Cận cảnh').trim(),
        sceneContext: refShot.sceneContext || '',
        motionEffect: ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'shake'].includes(body.motionEffect) ? body.motionEffect : 'zoom_in',
        sfx: ['boom', 'whoosh', 'hit'].includes(body.sfx) ? body.sfx : 'whoosh',
        emotion: ['angry', 'cold', 'calm', 'shocked', 'smug', 'sad', 'cry', 'fear', 'whisper', 'happy'].includes(body.emotion) ? body.emotion : 'calm',
        isSilent,
        bgColor: refShot.bgColor || '#0f172a',
        accentColor: refShot.accentColor || '#f59e0b',
        characterIds: Array.isArray(refShot.characterIds) && refShot.characterIds.length > 0
          ? [...refShot.characterIds]
          : (firstChar ? [firstChar.id] : []),
        speakerName: isSilent ? '' : (refShot.speakerName || firstChar?.name || ''),
        speakerPosition: ['left', 'right', 'center', 'auto'].includes(body.speakerPosition) ? body.speakerPosition : 'center',
        narrativeBeat: String(body.narrativeBeat || visualNoteVi).trim(),
        visualNoteVi,
        motionNoteVi,
        visualPrompt: translated.visualPrompt || refShot.visualPrompt || 'Close-up reaction shot, cinematic 9:16 depth',
        actionBeat: '',
        motionPrompt: translated.motionPrompt || 'subtle natural facial expression shift, soft eye blink, organic breathing',
        dialogueText: dlgText,
        subtitleText: dlgText,
        status: 'pending',
        imagePath: null,
        clipPath: null,
        takeNumber: 1
      };
      shots.splice(insertAt, 0, newShot);
      const reindexed = shots.map((s, idx) => ({ ...s, orderIndex: idx }));
      return sendJson(res, 201, enrichProject(saveProject({ ...p, shots: reindexed })));
    }

    // Move shot up/down
    const shotMoveMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/move$/);
    if (shotMoveMatch && method === 'POST') {
      const [, id, shotId] = shotMoveMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ hoàn tất.' });
      const body = await readBody(req);
      const shots = [...(p.shots || [])];
      const idx = shots.findIndex((s) => s.id === shotId);
      if (idx === -1) return sendJson(res, 404, { error: 'Không tìm thấy cảnh quay.' });
      const dir = body.direction === 'up' ? -1 : 1;
      const target = idx + dir;
      if (target >= 0 && target < shots.length) {
        [shots[idx], shots[target]] = [shots[target], shots[idx]];
      }
      const reindexed = shots.map((s, i) => ({ ...s, orderIndex: i }));
      return sendJson(res, 200, enrichProject(saveProject({ ...p, shots: reindexed })));
    }

    // Delete a single shot
    const shotDelMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)$/);
    if (shotDelMatch && method === 'DELETE') {
      const [, id, shotId] = shotDelMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ hoàn tất.' });
      if ((p.shots || []).length <= 1) {
        return sendJson(res, 400, { error: 'Phim cần giữ lại ít nhất 1 cảnh quay.' });
      }
      const shots = p.shots.filter((s) => s.id !== shotId).map((s, i) => ({ ...s, orderIndex: i }));
      return sendJson(res, 200, enrichProject(saveProject({ ...p, shots })));
    }

    // Update shot subtitle/motion/duration/Vietnamese visual & motion direction
    const shotPatchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)$/);
    if (shotPatchMatch && method === 'PATCH') {
      const [, id, shotId] = shotPatchMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      const body = await readBody(req);
      const settings = getSettings();
      const targetShot = (p.shots || []).find((s) => s.id === shotId);
      if (!targetShot) return sendJson(res, 404, { error: 'Không tìm thấy cảnh quay.' });

      const nextVisualVi = typeof body.visualNoteVi === 'string' ? body.visualNoteVi.trim() : (targetShot.visualNoteVi || '');
      const nextMotionVi = typeof body.motionNoteVi === 'string' ? body.motionNoteVi.trim() : (targetShot.motionNoteVi || '');
      const viVisualChanged = typeof body.visualNoteVi === 'string' && nextVisualVi && nextVisualVi !== (targetShot.visualNoteVi || '');
      const viMotionChanged = typeof body.motionNoteVi === 'string' && nextMotionVi && nextMotionVi !== (targetShot.motionNoteVi || '');

      let translated = {};
      if (viVisualChanged || viMotionChanged || body.translateFromVi === true) {
        translated = await translateShotDirectionVi({
          visualNoteVi: viVisualChanged || body.translateFromVi ? nextVisualVi : '',
          motionNoteVi: viMotionChanged || body.translateFromVi ? nextMotionVi : '',
          shot: {
            ...targetShot,
            speakerPosition: body.speakerPosition || targetShot.speakerPosition,
            emotion: body.emotion || targetShot.emotion,
            cameraType: body.cameraType || targetShot.cameraType
          },
          project: p,
          settings
        });
      }

      const VALID_EMOTIONS = ['angry', 'cold', 'calm', 'shocked', 'smug', 'sad', 'cry', 'fear', 'whisper', 'happy'];
      const shots = p.shots.map((s) => {
        if (s.id !== shotId) return s;
        const nextMotion = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'shake'].includes(body.motionEffect)
          ? body.motionEffect
          : s.motionEffect;
        const nextDuration = Number.isFinite(Number(body.durationSec)) && Number(body.durationSec) >= 1.5 && Number(body.durationSec) <= 10
          ? Number(Number(body.durationSec).toFixed(1))
          : s.durationSec;
        const nextSub = typeof body.subtitleText === 'string' ? body.subtitleText.trim() : s.subtitleText;
        const subChanged = nextSub !== s.subtitleText;
        const nextDlg = typeof body.dialogueText === 'string'
          ? body.dialogueText.trim()
          : (subChanged && p.dialogueLang !== 'en' ? nextSub : s.dialogueText);
        const nextIsSilent = !nextDlg && !nextSub;
        const dlgChanged = nextDlg !== s.dialogueText;
        const visualChanged = nextMotion !== s.motionEffect || nextDuration !== s.durationSec;
        const nextEmotion = VALID_EMOTIONS.includes(body.emotion)
          ? body.emotion
          : s.emotion;
        const nextPos = ['left', 'right', 'center', 'auto'].includes(body.speakerPosition)
          ? body.speakerPosition
          : (s.speakerPosition || 'auto');
        const nextBeat = typeof body.narrativeBeat === 'string' ? body.narrativeBeat.trim() : s.narrativeBeat;
        const nextVisualPrompt = translated.visualPrompt
          ? translated.visualPrompt
          : (typeof body.visualPrompt === 'string' && body.visualPrompt.trim() ? body.visualPrompt.trim() : s.visualPrompt);
        const nextMotionPrompt = translated.motionPrompt
          ? translated.motionPrompt
          : (typeof body.motionPrompt === 'string' ? body.motionPrompt.trim() : s.motionPrompt);
        const rawG = Number(body.motionGuidance);
        const nextGuidance = body.motionGuidance === '' || body.motionGuidance === null
          ? null
          : (Number.isFinite(rawG) && rawG >= 3.0 && rawG <= 6.0 ? Number(rawG.toFixed(1)) : (s.motionGuidance ?? null));
        const emoChanged = nextEmotion !== s.emotion;
        return {
          ...s,
          subtitleText: nextSub,
          dialogueText: nextDlg,
          isSilent: nextIsSilent,
          cameraType: typeof body.cameraType === 'string' ? body.cameraType.trim() : s.cameraType,
          motionEffect: nextMotion,
          sfx: ['boom', 'whoosh', 'hit'].includes(body.sfx) ? body.sfx : s.sfx,
          emotion: nextEmotion,
          speakerPosition: nextPos,
          narrativeBeat: nextBeat,
          visualNoteVi: nextVisualVi,
          motionNoteVi: nextMotionVi,
          visualPrompt: nextVisualPrompt,
          motionPrompt: nextMotionPrompt,
          motionGuidance: nextGuidance,
          durationSec: nextDuration,
          needsRerender: Boolean(s.needsRerender || visualChanged),
          needsVoiceRerender: Boolean(s.needsVoiceRerender || dlgChanged || emoChanged)
        };
      });
      return sendJson(res, 200, {
        ...enrichProject(saveProject({ ...p, shots })),
        translatedBy: translated.translatedBy || null
      });
    }

    // Upload custom MP4 clip for a single shot (e.g. from Colab / Kling / Hailuo)
    const clipUploadMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/clip$/);
    if (clipUploadMatch && method === 'POST') {
      const [, id, shotId] = clipUploadMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim này đang được xử lý, vui lòng chờ.' });
      const idx = (p.shots || []).findIndex((s) => s.id === shotId);
      if (idx === -1) return sendJson(res, 404, { error: 'Không tìm thấy cảnh quay.' });

      const rawBuf = await readRawBuffer(req, 60 * 1024 * 1024);
      if (!rawBuf || rawBuf.length < 1024) {
        return sendJson(res, 400, { error: 'File video không hợp lệ hoặc bị rỗng.' });
      }
      const projectDir = path.join(STORAGE_DIR, id);
      fs.mkdirSync(projectDir, { recursive: true });
      const tag = `custom_${Date.now() % 100000}`;
      const rawName = `shot_${idx}_${tag}_raw.mp4`;
      const clipName = `clip_${idx}_${tag}.mp4`;
      fs.writeFileSync(path.join(projectDir, rawName), rawBuf);
      try {
        await normalizeVideoClip({
          inputName: rawName,
          outputName: clipName,
          projectDir,
          durationSec: p.shots[idx].durationSec || 4
        });
      } finally {
        try { fs.unlinkSync(path.join(projectDir, rawName)); } catch { /* ignore */ }
      }
      const shots = p.shots.map((s, i) => (
        i === idx ? { ...s, clipPath: clipName, customClip: true, needsRerender: false, status: 'done' } : s
      ));
      return sendJson(res, 200, enrichProject(saveProject({ ...p, shots })));
    }

    // Animate a single shot via Motion & Lip-Sync Worker (keeps original image, 0 image tokens)
    const animateShotMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/animate$/);
    if (animateShotMatch && method === 'POST') {
      const [, id, shotId] = animateShotMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      startAnimateSingleShot(id, shotId);
      return sendJson(res, 202, enrichProject(getProject(id)));
    }

    // Reroll single shot
    const rerollMatch = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/reroll$/);
    if (rerollMatch && method === 'POST') {
      const [, id, shotId] = rerollMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      startRerollShot(id, shotId);
      return sendJson(res, 202, enrichProject(getProject(id)));
    }

    // Upload custom reference avatar image for a character (locks exact IP-Adapter face!)
    const charAvatarMatch = pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/avatar$/);
    if (charAvatarMatch && method === 'POST') {
      const [, id, charId] = charAvatarMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ xong bước hiện tại rồi đổi ảnh mặt.' });
      const chars = Array.isArray(p.characters) ? [...p.characters] : [];
      const cIdx = chars.findIndex((c) => c.id === charId);
      if (cIdx === -1) return sendJson(res, 404, { error: 'Không tìm thấy nhân vật.' });

      const rawBuf = await readRawBuffer(req, 10 * 1024 * 1024);
      if (!rawBuf || rawBuf.length < 256) {
        return sendJson(res, 400, { error: 'File ảnh không hợp lệ hoặc bị rỗng.' });
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const ext = ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : ct.includes('webp') ? '.webp' : '.png';
      const dir = path.join(STORAGE_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const safeCharId = String(charId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || String(cIdx);
      const fileName = `char_${safeCharId}_custom_${Date.now()}${ext}`;
      fs.writeFileSync(path.join(dir, fileName), rawBuf);

      chars[cIdx] = { ...chars[cIdx], avatarPath: fileName, isMain: true };
      const nextLocked = Array.isArray(p.lockedCharacters)
        ? p.lockedCharacters.map((lc) => (lc.id === charId ? { ...lc, avatarPath: fileName } : lc))
        : p.lockedCharacters;
      const saved = saveProject({
        ...p,
        characters: chars,
        ...(Array.isArray(nextLocked) ? { lockedCharacters: nextLocked } : {})
      });
      return sendJson(res, 200, enrichProject(saved));
    }

    // Apply a saved face from Cast Library to a single character (100% opt-in!)
    const applyCastMatch = pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/apply-cast$/);
    if (applyCastMatch && method === 'POST') {
      const [, id, charId] = applyCastMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ xong bước hiện tại.' });
      const body = await readBody(req);
      const castEntry = listCastLibrary().find((it) => it.id === body?.castId);
      if (!castEntry) return sendJson(res, 404, { error: 'Không tìm thấy ảnh mặt trong Kho.' });
      const srcPath = path.join(CAST_DIR, castEntry.fileName);
      if (!fs.existsSync(srcPath)) return sendJson(res, 404, { error: 'File ảnh trong Kho không còn tồn tại.' });

      const chars = Array.isArray(p.characters) ? [...p.characters] : [];
      const cIdx = chars.findIndex((c) => c.id === charId);
      if (cIdx === -1) return sendJson(res, 404, { error: 'Không tìm thấy nhân vật.' });
      const ext = path.extname(castEntry.fileName) || '.png';
      const dir = path.join(STORAGE_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const safeCharId = String(charId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || String(cIdx);
      const fileName = `char_${safeCharId}_cast_${Date.now()}${ext}`;
      fs.copyFileSync(srcPath, path.join(dir, fileName));

      chars[cIdx] = { ...chars[cIdx], avatarPath: fileName, isMain: true };
      const nextLocked = Array.isArray(p.lockedCharacters)
        ? p.lockedCharacters.map((lc) => (lc.id === charId ? { ...lc, avatarPath: fileName } : lc))
        : p.lockedCharacters;
      const saved = saveProject({
        ...p,
        characters: chars,
        ...(Array.isArray(nextLocked) ? { lockedCharacters: nextLocked } : {})
      });
      return sendJson(res, 200, enrichProject(saved));
    }

    // Create sequel episode keeping the exact cast & portraits (0 portrait image tokens)
    const sequelMatch = pathname.match(/^\/api\/projects\/([^/]+)\/sequel$/);
    if (sequelMatch && method === 'POST') {
      const prevId = sequelMatch[1];
      const prev = getProject(prevId);
      if (!prev) return sendJson(res, 404, { error: 'Không tìm thấy phim gốc.' });
      const body = await readBody(req);
      const nextId = crypto.randomUUID();
      const prevDir = path.join(STORAGE_DIR, prevId);
      const nextDir = path.join(STORAGE_DIR, nextId);
      fs.mkdirSync(nextDir, { recursive: true });

      const lockedChars = (prev.characters || []).map((c) => {
        let avatarPath = null;
        if (c.avatarPath && fs.existsSync(path.join(prevDir, c.avatarPath))) {
          fs.copyFileSync(path.join(prevDir, c.avatarPath), path.join(nextDir, c.avatarPath));
          avatarPath = c.avatarPath;
        }
        return { ...c, avatarPath };
      });
      const epNum = Number(prev.episodeNumber || 1) + 1;
      const customIdea = String(body.idea || '').trim();
      const idea = customIdea || `Tiếp nối trực tiếp sau kết thúc của tập ${epNum - 1} ("${prev.title}"): ${prev.logline || prev.idea}`;
      const project = saveProject({
        id: nextId,
        title: `${prev.title.replace(/\s*\(Tập \d+\)$/i, '')} (Tập ${epNum})`,
        idea,
        episodeNumber: epNum,
        parentProjectId: prevId,
        baseSeed: Number.isInteger(prev.baseSeed) ? prev.baseSeed : (100000000 + Math.floor(Math.random() * 1900000000)),
        previousLogline: prev.logline || prev.idea || '',
        lockedCharacters: lockedChars,
        style: prev.style || 'drama',
        visualPreset: prev.visualPreset || prev.visualProfilePreset || getSettings().stylePreset || 'donghua',
        duration: [0, 15, 20, 30, 45, 60, 90].includes(Number(body.duration)) ? Number(body.duration) : (prev.duration ?? 20),
        dialogueLang: prev.dialogueLang || 'vi',
        mode: prev.mode || getSettings().mode || 'api',
        status: 'queued',
        error: null,
        characters: lockedChars,
        shots: [],
        outputVideo: null,
        outputSrt: null,
        progress: { step: 1, label: `Đang viết kịch bản Tập ${epNum}...`, detail: 'Giữ nguyên dàn nhân vật tập trước', percent: 5 }
      });
      startAutoPilot(project.id);
      return sendJson(res, 202, enrichProject(project));
    }

    // Cleanup unused temporary / old take files inside a project folder (keeps final.mp4, portraits, active shot files)
    const cleanupMatch = pathname.match(/^\/api\/projects\/([^/]+)\/cleanup$/);
    if (cleanupMatch && method === 'POST') {
      const id = cleanupMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim đang chạy, hãy chờ hoàn tất rồi dọn file.' });
      const dir = path.join(STORAGE_DIR, id);
      if (!fs.existsSync(dir)) return sendJson(res, 200, { ok: true, deletedCount: 0, freedBytes: 0, freedMB: 0 });

      const keep = new Set();
      if (p.outputVideo) keep.add(path.basename(p.outputVideo));
      if (p.outputSrt) keep.add(path.basename(p.outputSrt));
      for (const c of (p.characters || [])) {
        if (c.avatarPath) keep.add(path.basename(c.avatarPath));
      }
      for (const s of (p.shots || [])) {
        if (s.imagePath) keep.add(path.basename(s.imagePath));
        if (s.clipPath) keep.add(path.basename(s.clipPath));
        if (s.voicePath) keep.add(path.basename(s.voicePath));
      }

      let deletedCount = 0;
      let freedBytes = 0;
      for (const name of fs.readdirSync(dir)) {
        if (keep.has(name)) continue;
        const fp = path.join(dir, name);
        try {
          const st = fs.statSync(fp);
          if (!st.isFile()) continue;
          fs.unlinkSync(fp);
          deletedCount++;
          freedBytes += st.size;
        } catch { /* ignore locked file */ }
      }
      return sendJson(res, 200, {
        ok: true,
        deletedCount,
        freedBytes,
        freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2))
      });
    }

    // Resume project from where it stopped (keeps already generated script, portraits, voice, and images)
    const resumeMatch = pathname.match(/^\/api\/projects\/([^/]+)\/resume$/);
    if (resumeMatch && method === 'POST') {
      const id = resumeMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      startResumeProject(id);
      return sendJson(res, 202, enrichProject(getProject(id)));
    }

    // Animate existing project shots via Motion & Lip-Sync Worker (0 image tokens wasted)
    const animateMatch = pathname.match(/^\/api\/projects\/([^/]+)\/animate$/);
    if (animateMatch && method === 'POST') {
      const id = animateMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      startAnimateExistingProject(id);
      return sendJson(res, 202, enrichProject(getProject(id)));
    }

    // Export project shot pack (.zip) for offline/batch Colab Wan2.1 + Wav2Lip rendering
    const exportZipMatch = pathname.match(/^\/api\/projects\/([^/]+)\/export-zip$/);
    if (exportZipMatch && method === 'GET') {
      const id = exportZipMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      const projectDir = path.join(STORAGE_DIR, id);
      const settings = getSettings();
      const tmpPackDir = path.join(CACHE_DIR, `pack_${id.slice(0, 8)}_${Date.now()}`);
      const zipPath = path.join(CACHE_DIR, `ai-drama-${id.slice(0, 8)}-pack.zip`);
      fs.mkdirSync(path.join(tmpPackDir, 'shots'), { recursive: true });
      fs.mkdirSync(path.join(tmpPackDir, 'voices'), { recursive: true });

      const manifestShots = [];
      for (let i = 0; i < (p.shots || []).length; i++) {
        const s = p.shots[i];
        let imageFile = null;
        if (s.imagePath && fs.existsSync(path.join(projectDir, s.imagePath))) {
          imageFile = `shots/shot_${i}${path.extname(s.imagePath) || '.png'}`;
          fs.copyFileSync(path.join(projectDir, s.imagePath), path.join(tmpPackDir, imageFile));
        }
        let voiceFile = null;
        if (s.voicePath && fs.existsSync(path.join(projectDir, s.voicePath))) {
          voiceFile = `voices/voice_${i}${path.extname(s.voicePath) || '.mp3'}`;
          fs.copyFileSync(path.join(projectDir, s.voicePath), path.join(tmpPackDir, voiceFile));
        }
        const mode = pickShotMotionMode(s, settings.motionMode || 'auto');
        const dur = s.durationSec || 4;
        const preset = resolveMotionPreset(settings.motionQuality || 'balanced', dur);
        manifestShots.push({
          orderIndex: i,
          id: s.id,
          mode,
          quality: preset.quality,
          steps: preset.steps,
          numFrames: preset.numFrames,
          speakerCount: Array.isArray(s.characterIds) && s.characterIds.length > 0 ? s.characterIds.length : 1,
          prompt: buildMotionPrompt(s, mode, p.style || 'drama'),
          motionEffect: s.motionEffect || 'zoom_in',
          durationSec: dur,
          emotion: s.emotion || 'calm',
          imageFile,
          voiceFile
        });
      }
      fs.writeFileSync(
        path.join(tmpPackDir, 'manifest.json'),
        JSON.stringify({ projectId: id, title: p.title, style: p.style, motionQuality: settings.motionQuality || 'balanced', shots: manifestShots }, null, 2),
        'utf8'
      );
      try {
        await createZipFromDir(tmpPackDir, zipPath);
        const buf = fs.readFileSync(zipPath);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="ai-drama-${id.slice(0, 8)}-pack.zip"`,
          'Content-Length': buf.length
        });
        res.end(buf);
        return;
      } finally {
        try { fs.rmSync(tmpPackDir, { recursive: true, force: true }); } catch { /* ignore */ }
        try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch { /* ignore */ }
      }
    }

    // Import animated clips pack (.zip) from Colab batch -> normalize & update shots
    const importZipMatch = pathname.match(/^\/api\/projects\/([^/]+)\/import-clips-zip$/);
    if (importZipMatch && method === 'POST') {
      const id = importZipMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      if (isProjectRunning(id)) return sendJson(res, 409, { error: 'Phim này đang được xử lý, vui lòng chờ.' });

      const rawBuf = await readRawBuffer(req, 150 * 1024 * 1024);
      if (!rawBuf || rawBuf.length < 100) {
        return sendJson(res, 400, { error: 'File ZIP không hợp lệ.' });
      }
      const tmpZip = path.join(CACHE_DIR, `import_${id.slice(0, 8)}_${Date.now()}.zip`);
      const tmpOut = path.join(CACHE_DIR, `import_dir_${id.slice(0, 8)}_${Date.now()}`);
      const projectDir = path.join(STORAGE_DIR, id);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(tmpZip, rawBuf);
      try {
        await extractZipToDir(tmpZip, tmpOut);
        const allMp4 = [];
        const walk = (d) => {
          for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, ent.name);
            if (ent.isDirectory()) walk(full);
            else if (ent.name.toLowerCase().endsWith('.mp4')) allMp4.push(full);
          }
        };
        walk(tmpOut);
        if (allMp4.length === 0) {
          return sendJson(res, 400, { error: 'Không tìm thấy file .mp4 nào trong file ZIP.' });
        }

        const shots = [...(p.shots || [])];
        let importedCount = 0;
        const tag = `zip_${Date.now() % 100000}`;
        for (const mp4Full of allMp4) {
          const base = path.basename(mp4Full).toLowerCase();
          const m = base.match(/(?:clip|shot)[_-]?(\d+)/);
          if (!m) continue;
          const idx = Number(m[1]);
          if (!Number.isInteger(idx) || idx < 0 || idx >= shots.length) continue;
          const rawName = `shot_${idx}_${tag}_raw.mp4`;
          const clipName = `clip_${idx}_${tag}.mp4`;
          fs.copyFileSync(mp4Full, path.join(projectDir, rawName));
          try {
            await normalizeVideoClip({
              inputName: rawName,
              outputName: clipName,
              projectDir,
              durationSec: shots[idx].durationSec || 4
            });
            shots[idx] = { ...shots[idx], clipPath: clipName, customClip: true, motionApplied: true, needsRerender: false, status: 'done' };
            importedCount++;
          } finally {
            try { fs.unlinkSync(path.join(projectDir, rawName)); } catch { /* ignore */ }
          }
        }
        if (importedCount === 0) {
          return sendJson(res, 400, { error: 'Không khớp được tên clip (cần dạng clip_0.mp4, clip_1.mp4...).' });
        }
        const saved = saveProject({ ...p, shots });
        return sendJson(res, 200, { ...enrichProject(saved), importedCount });
      } finally {
        try { fs.rmSync(tmpOut, { recursive: true, force: true }); } catch { /* ignore */ }
        try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      }
    }

    // Reassemble final video
    const reassembleMatch = pathname.match(/^\/api\/projects\/([^/]+)\/reassemble$/);
    if (reassembleMatch && method === 'POST') {
      const id = reassembleMatch[1];
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      startReassemble(id);
      return sendJson(res, 202, enrichProject(getProject(id)));
    }

    // Downloads
    const dlMatch = pathname.match(/^\/api\/projects\/([^/]+)\/download\/(mp4|srt)$/);
    if (dlMatch && method === 'GET') {
      const [, id, kind] = dlMatch;
      const p = getProject(id);
      if (!p) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });
      const fileName = kind === 'mp4' ? p.outputVideo : p.outputSrt;
      if (!fileName) return sendJson(res, 404, { error: 'Chưa có file xuất.' });
      const fullPath = safeJoin(STORAGE_DIR, `${id}/${fileName}`);
      if (!fullPath) return sendJson(res, 403, { error: 'Đường dẫn không hợp lệ.' });
      const slug = `ai-drama-${id.slice(0, 8)}.${kind}`;
      return serveFileWithRange(req, res, fullPath, slug);
    }

    // Serve Cast Library images from assets/cast
    if (pathname.startsWith('/cast-assets/') && method === 'GET') {
      const rel = decodeURIComponent(pathname.slice('/cast-assets/'.length));
      const fullPath = safeJoin(CAST_DIR, rel);
      if (!fullPath) return sendJson(res, 403, { error: 'Đường dẫn không hợp lệ.' });
      return serveFileWithRange(req, res, fullPath);
    }

    // Serve generated media from D:\ai-drama-studio\storage
    if (pathname.startsWith('/media/') && method === 'GET') {
      const rel = pathname.slice('/media/'.length);
      const fullPath = safeJoin(STORAGE_DIR, rel);
      if (!fullPath) return sendJson(res, 403, { error: 'Đường dẫn không hợp lệ.' });
      return serveFileWithRange(req, res, fullPath);
    }

    // Serve static frontend files
    if (method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
      const fullPath = safeJoin(PUBLIC_DIR, rel);
      if (fullPath && fs.existsSync(fullPath) && !fs.statSync(fullPath).isDirectory()) {
        return serveFileWithRange(req, res, fullPath);
      }
      if (path.extname(rel)) {
        return sendJson(res, 404, { error: 'Không tìm thấy tài nguyên.' });
      }
      // Fallback to SPA index
      return serveFileWithRange(req, res, path.join(PUBLIC_DIR, 'index.html'));
    }

    sendJson(res, 404, { error: 'Không tìm thấy endpoint.' });
  } catch (err) {
    console.error('[Server Error]', err);
    const status = err.statusCode || 500;
    sendJson(res, status, { error: err.message || 'Lỗi server nội bộ.' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n🎬 AI Drama Studio đang chạy tại: http://localhost:${PORT}`);
  console.log(`📁 Toàn bộ dữ liệu lưu tại: ${ROOT_DIR}\n`);
});
