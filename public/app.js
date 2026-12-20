const state = {
  options: {
    duration: 20,
    style: 'drama',
    dialogueLang: 'vi',
    mode: 'mock'
  },
  projects: [],
  activeProjectId: null,
  activeProject: null,
  pollTimer: null,
  lastCharsSig: '',
  lastShotsSig: ''
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const STYLE_PRESET_PROMPTS = {
  donghua: 'high-end Chinese 3D donghua CG render, Unreal Engine 5 quality, ultra realistic skin texture and fine hair strands, sharp handsome facial features, consistent semi-realistic proportions, luxury cinematic volumetric lighting, shallow depth of field, vertical 9:16 film frame, no cartoon, no Pixar style, no text, no watermark',
  kdrama: 'photorealistic cinematic live-action K-drama film still, 35mm lens, natural realistic skin texture, sharp focus, dramatic soft studio lighting, shallow depth of field, vertical 9:16, consistent actor face, no 3D render, no cartoon, no text, no watermark',
  anime: 'high-budget cinematic anime film still, Makoto Shinkai and Ufotable quality, sharp linework, rich dramatic lighting, expressive detailed eyes, consistent character design, vertical 9:16 composition, no chibi, no text, no watermark'
};

const MODE_LABELS = {
  mock: { text: 'Demo miễn phí ($0)', cls: 'pill pill-demo' },
  api: { text: 'API Online', cls: 'pill pill-api' },
  comfyui: { text: 'ComfyUI riêng', cls: 'pill pill-comfyui' }
};

const STATUS_LABELS = {
  queued: 'Chờ',
  running: 'Đang làm',
  review_script: 'Chờ duyệt',
  completed: 'Xong',
  error: 'Lỗi'
};

function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function syncModePill() {
  const info = MODE_LABELS[state.options.mode] || MODE_LABELS.mock;
  const pill = $('#activeModePill');
  pill.textContent = info.text;
  pill.className = info.cls;
}

function bindOptionChips() {
  $$('.chip-row').forEach((row) => {
    const group = row.dataset.group;
    row.querySelectorAll('.chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        row.querySelectorAll('.chip').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.options[group] = group === 'duration' ? Number(btn.dataset.value) : btn.dataset.value;
        if (group === 'mode') syncModePill();
      });
    });
  });

  $$('.link-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('#ideaInput').value = btn.dataset.idea || '';
      $('#ideaInput').focus();
    });
  });
}

async function checkHealth() {
  try {
    const data = await api('/api/health');
    const badge = $('#healthBadge');
    if (data.ffmpeg?.available) {
      badge.textContent = data.ffmpeg.hasLibass ? 'FFmpeg + Phụ đề OK' : 'FFmpeg OK (thiếu libass)';
      badge.className = data.ffmpeg.hasLibass ? 'badge badge-ok' : 'badge badge-warn';
    } else {
      badge.textContent = 'Không tìm thấy FFmpeg';
      badge.className = 'badge badge-warn';
    }
  } catch {
    $('#healthBadge').textContent = 'Lỗi kết nối';
  }
}

async function loadProjects() {
  const data = await api('/api/projects');
  state.projects = data.projects || [];
  renderProjectList();
  if (!state.activeProjectId && state.projects.length > 0) {
    selectProject(state.projects[0].id);
  } else if (state.activeProjectId) {
    const stillExists = state.projects.find((p) => p.id === state.activeProjectId);
    if (!stillExists) {
      state.activeProjectId = null;
      state.activeProject = null;
      renderActiveProject();
    }
  }
}

function renderProjectList() {
  const container = $('#projectList');
  const clearBtn = $('#clearErrorsBtn');
  const errCount = state.projects.filter((p) => p.status === 'error').length;
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', errCount === 0);
    clearBtn.textContent = `Dọn lỗi (${errCount})`;
  }
  if (state.projects.length === 0) {
    container.innerHTML = '<div class="empty-hint">Chưa có phim nào. Nhập ý tưởng ở bên cạnh để tạo ngay!</div>';
    return;
  }
  container.innerHTML = state.projects
    .map((p) => {
      const active = p.id === state.activeProjectId ? 'active' : '';
      const st = STATUS_LABELS[p.status] || p.status;
      return `
        <div class="project-item ${active}" data-id="${escapeHtml(p.id)}" role="button" tabindex="0">
          <div class="project-item-main">
            <div class="project-item-title">${escapeHtml(p.title)}</div>
            <div class="project-item-meta">
              <span>${p.actualDuration || p.duration}s</span>
              <span>${escapeHtml(st)}</span>
            </div>
          </div>
          <button type="button" class="project-item-del" data-del-id="${escapeHtml(p.id)}" title="Xóa phim này">✕</button>
        </div>`;
    })
    .join('');

  container.querySelectorAll('.project-item').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.project-item-del')) return;
      selectProject(el.dataset.id);
    });
  });
  container.querySelectorAll('.project-item-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteProjectById(btn.dataset.delId);
    });
  });
}

async function selectProject(id) {
  state.activeProjectId = id;
  renderProjectList();
  try {
    const p = await api(`/api/projects/${id}`);
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
  } catch (err) {
    showToast(err.message);
  }
}

function managePolling(p) {
  clearTimeout(state.pollTimer);
  if (p && (p.isRunning || p.status === 'running' || p.status === 'queued')) {
    state.pollTimer = setTimeout(async () => {
      if (state.activeProjectId !== p.id) return;
      try {
        const fresh = await api(`/api/projects/${p.id}`);
        state.activeProject = fresh;
        const idx = state.projects.findIndex((x) => x.id === fresh.id);
        if (idx >= 0) state.projects[idx] = fresh;
        renderProjectList();
        renderActiveProject();
        managePolling(fresh);
      } catch {
        managePolling(p);
      }
    }, 1000);
  }
}

function renderActiveProject() {
  const p = state.activeProject;
  const errEl = $('#errorBanner');
  if (!p) {
    $('#pipelineCard').classList.add('hidden');
    $('#charactersCard').classList.add('hidden');
    $('#shotsCard').classList.add('hidden');
    errEl.classList.add('hidden');
    state.lastCharsSig = '';
    state.lastShotsSig = '';
    updatePreview(null);
    return;
  }

  $('#pipelineCard').classList.remove('hidden');
  $('#projTitle').textContent = p.title || 'Phim ngắn AI';
  $('#projLogline').textContent = p.logline || p.idea || '';

  if (p.status === 'error' && p.error) {
    errEl.textContent = `⚠️ ${p.error}`;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  const approveBtn = $('#approveScriptBtn');
  if (approveBtn) {
    approveBtn.classList.toggle('hidden', !(p.status === 'review_script' && !p.isRunning));
  }

  const resumeBtn = $('#resumeProjectBtn');
  if (resumeBtn) {
    const canResume = p.status === 'error' && !p.isRunning && ((p.characters && p.characters.length > 0) || (p.shots && p.shots.length > 0));
    resumeBtn.classList.toggle('hidden', !canResume);
  }
  const sequelBtn = $('#sequelProjectBtn');
  if (sequelBtn) {
    const canSequel = !p.isRunning && Array.isArray(p.characters) && p.characters.length > 0;
    sequelBtn.classList.toggle('hidden', !canSequel);
  }

  // Pipeline steps
  const currentStep = p.progress?.step || 0;
  const isCompleted = p.status === 'completed';
  $$('.step-item').forEach((item) => {
    const sNum = Number(item.dataset.step);
    item.classList.remove('active', 'done');
    if (isCompleted || sNum < currentStep) item.classList.add('done');
    else if (sNum === currentStep && p.status !== 'error') item.classList.add('active');
  });

  const pct = p.progress?.percent ?? (isCompleted ? 100 : 0);
  $('#progressFill').style.width = `${pct}%`;
  const progLabel = p.progress?.label || '';
  const progDetail = p.progress?.detail || '';
  $('#progressDetail').textContent = progLabel && progDetail && progLabel !== progDetail
    ? `${progLabel} — ${progDetail}`
    : (progDetail || progLabel || '');
  $('#progressPercent').textContent = `${pct}%`;

  // Characters (tránh nháy ảnh khi polling 1s)
  const chars = p.characters || [];
  if (chars.length > 0) {
    $('#charactersCard').classList.remove('hidden');
    const charsSig = JSON.stringify(chars.map((c) => [c.id, c.name, c.role, c.avatarUrl || '']));
    if (charsSig !== state.lastCharsSig) {
      state.lastCharsSig = charsSig;
      $('#characterList').innerHTML = chars
        .map(
          (c) => `
          <div class="char-card">
            ${c.avatarUrl ? `<img class="char-avatar" src="${escapeHtml(c.avatarUrl)}" alt="${escapeHtml(c.name)}" />` : `<div class="char-avatar"></div>`}
            <div>
              <div class="char-name">${escapeHtml(c.name)}</div>
              <div class="char-role">${escapeHtml(c.role)}</div>
            </div>
          </div>`
        )
        .join('');
    }
  } else {
    state.lastCharsSig = '';
    $('#charactersCard').classList.add('hidden');
  }

  // Shots (chỉ render lại khi dữ liệu cảnh thực sự đổi để không nháy ảnh)
  const shots = p.shots || [];
  if (shots.length > 0) {
    $('#shotsCard').classList.remove('hidden');
    const shotsSig = JSON.stringify([
      Boolean(p.isRunning),
      shots.map((s) => [s.id, s.imageUrl || '', s.clipUrl || '', s.voiceUrl || '', s.durationSec, s.takeNumber, s.cameraType, s.motionEffect, s.subtitleText, s.narrativeBeat || '', s.speakerPosition || '', s.emotion || '', s.status, Boolean(s.motionApplied), s.motionError || ''])
    ]);
    if (shotsSig !== state.lastShotsSig) {
      state.lastShotsSig = shotsSig;
      $('#shotGrid').innerHTML = shots
        .map((s, idx) => {
          const disabled = p.isRunning ? 'disabled' : '';
          const posTag = s.speakerPosition && s.speakerPosition !== 'auto' ? ` · 🎯 ${s.speakerPosition}` : '';
          const beatHtml = s.narrativeBeat ? `<div class="muted small" style="font-size:11px;margin:2px 0 4px;line-height:1.3;">${escapeHtml(s.narrativeBeat)}</div>` : '';
          const playOverlay = s.clipUrl
            ? `<button type="button" class="btn-play-clip" data-clip="${escapeHtml(s.clipUrl)}" title="Bấm để xem trực tiếp clip động cảnh này" style="position:absolute;right:8px;bottom:8px;padding:4px 8px;border-radius:999px;border:1px solid rgba(255,255,255,.35);background:rgba(15,23,42,.82);color:#fff;font-size:11px;font-weight:700;cursor:pointer;">▶ Xem clip</button>`
            : '';
          const voiceBtn = s.voiceUrl
            ? `<button type="button" class="btn btn-secondary btn-sm btn-play-voice" data-voice="${escapeHtml(s.voiceUrl)}" title="Nghe thử giọng cảnh này">🔊 Giọng</button>`
            : '';
          return `
          <div class="shot-card">
            <div class="shot-thumb-wrap" style="position:relative;">
              ${s.imageUrl ? `<img src="${escapeHtml(s.imageUrl)}" alt="Cảnh ${idx + 1}" />` : ''}
              <span class="shot-badge">Cảnh ${idx + 1} · ${s.durationSec}s${s.takeNumber > 1 ? ` · T${s.takeNumber}` : ''}</span>
              ${playOverlay}
            </div>
            <div class="shot-body">
              <div class="shot-meta">${escapeHtml(s.cameraType)} · ${escapeHtml(s.motionEffect)}${posTag} ${s.motionApplied ? '<span style="color:#4ade80;font-weight:700;">· 🎬 Video AI</span>' : (s.motionError ? `<span style="color:#f87171;font-weight:700;" title="${escapeHtml(s.motionError)}">· ⚠️ Lỗi AI (Ken Burns)</span>` : '<span style="color:#fbbf24;">· Ảnh tĩnh</span>')}</div>
              ${beatHtml}
              <div class="shot-sub">${escapeHtml(s.subtitleText)}</div>
              <div class="shot-actions">
                ${voiceBtn}
                <button type="button" class="btn btn-secondary btn-sm btn-edit-shot" data-id="${escapeHtml(s.id)}" ${disabled}>✏️ Sửa</button>
                <button type="button" class="btn btn-secondary btn-sm btn-reroll-shot" data-id="${escapeHtml(s.id)}" ${disabled}>🔄 Vẽ lại</button>
                <button type="button" class="btn btn-secondary btn-sm btn-animate-shot" data-id="${escapeHtml(s.id)}" ${disabled}>🎬 Động lại</button>
                <button type="button" class="btn btn-secondary btn-sm btn-upload-clip" data-id="${escapeHtml(s.id)}" ${disabled}>📤 ${s.customClip ? 'MP4 ✓' : 'Clip MP4'}</button>
              </div>
            </div>
          </div>`;
        })
        .join('');

      $$('.btn-play-clip').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const wrap = btn.closest('.shot-thumb-wrap');
          const existing = wrap.querySelector('video.shot-inline-vid');
          if (existing) {
            existing.pause();
            existing.remove();
            const img = wrap.querySelector('img');
            if (img) img.style.display = '';
            btn.textContent = '▶ Xem clip';
            return;
          }
          const img = wrap.querySelector('img');
          if (img) img.style.display = 'none';
          const v = document.createElement('video');
          v.className = 'shot-inline-vid';
          v.src = btn.dataset.clip;
          v.controls = true;
          v.autoplay = true;
          v.loop = true;
          v.playsInline = true;
          v.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
          wrap.insertBefore(v, wrap.firstChild);
          btn.textContent = '⏹ Đóng clip';
        });
      });
      $$('.btn-play-voice').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (window._shotVoicePlayer) {
            try { window._shotVoicePlayer.pause(); } catch {}
          }
          const a = new Audio(btn.dataset.voice);
          window._shotVoicePlayer = a;
          a.play().catch(() => showToast('Không phát được file giọng.'));
        });
      });

      $$('.btn-edit-shot').forEach((btn) => {
        btn.addEventListener('click', () => openShotModal(btn.dataset.id));
      });
      $$('.btn-reroll-shot').forEach((btn) => {
        btn.addEventListener('click', () => rerollShot(btn.dataset.id));
      });
      $$('.btn-animate-shot').forEach((btn) => {
        btn.addEventListener('click', () => animateSingleShot(btn.dataset.id));
      });
      $$('.btn-upload-clip').forEach((btn) => {
        btn.addEventListener('click', () => uploadShotClip(btn.dataset.id));
      });
    }
  } else {
    state.lastShotsSig = '';
    $('#shotsCard').classList.add('hidden');
  }

  $('#reassembleBtn').disabled = Boolean(p.isRunning || shots.length === 0);
  const animBtn = $('#animateProjectBtn');
  if (animBtn) animBtn.disabled = Boolean(p.isRunning || shots.length === 0);
  const expBtn = $('#exportPackBtn');
  if (expBtn) {
    expBtn.classList.toggle('disabled', Boolean(p.isRunning || shots.length === 0));
    expBtn.href = shots.length > 0 ? `/api/projects/${p.id}/export-zip` : '#';
  }
  const impBtn = $('#importPackBtn');
  if (impBtn) impBtn.disabled = Boolean(p.isRunning || shots.length === 0);
  updatePreview(p);
}

function updatePreview(p) {
  const video = $('#previewVideo');
  const ph = $('#previewPlaceholder');
  const dlMp4 = $('#downloadMp4Btn');
  const dlSrt = $('#downloadSrtBtn');
  const durBadge = $('#durationBadge');

  if (!p || !p.outputVideoUrl) {
    video.classList.add('hidden');
    video.pause();
    video.removeAttribute('src');
    delete video.dataset.currentSrc;
    video.load();
    ph.classList.remove('hidden');
    dlMp4.classList.add('disabled');
    dlMp4.href = '#';
    dlSrt.classList.add('disabled');
    dlSrt.href = '#';
    durBadge.textContent = p ? `${p.duration || 0}s` : '0s';
    return;
  }

  durBadge.textContent = `${p.actualDuration || p.duration}s`;
  if (video.dataset.currentSrc !== p.outputVideoUrl) {
    video.src = p.outputVideoUrl;
    video.dataset.currentSrc = p.outputVideoUrl;
  }
  video.classList.remove('hidden');
  ph.classList.add('hidden');

  dlMp4.classList.remove('disabled');
  dlMp4.href = `/api/projects/${p.id}/download/mp4`;
  dlSrt.classList.remove('disabled');
  dlSrt.href = `/api/projects/${p.id}/download/srt`;
}

async function createProject() {
  const idea = $('#ideaInput').value.trim();
  if (!idea) {
    showToast('Vui lòng nhập ý tưởng phim trước nhé!');
    $('#ideaInput').focus();
    return;
  }
  const btn = $('#createBtn');
  btn.disabled = true;
  try {
    const p = await api('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ idea, ...state.options })
    });
    state.projects.unshift(p);
    state.activeProjectId = p.id;
    state.activeProject = p;
    renderProjectList();
    renderActiveProject();
    managePolling(p);
    showToast('Đang chạy Auto-Pilot tạo phim...');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function uploadShotClip(shotId) {
  if (!state.activeProjectId) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/mp4,video/webm,video/*';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    showToast('Đang tải và chuẩn hóa clip MP4 (9:16)...');
    try {
      const res = await fetch(`/api/projects/${state.activeProjectId}/shots/${shotId}/clip`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'video/mp4' },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.activeProject = data;
      state.lastShotsSig = '';
      renderActiveProject();
      showToast('Đã gắn clip MP4 mới! Bấm "Ghép lại video" để xuất phim.');
    } catch (err) {
      showToast(err.message);
    }
  };
  input.click();
}

async function animateSingleShot(shotId) {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}/animate`, { method: 'POST' });
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
    showToast('Đang tạo lại chuyển động cho đúng cảnh này trên Colab GPU...');
  } catch (err) {
    showToast(err.message);
  }
}

async function rerollShot(shotId) {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}/reroll`, { method: 'POST' });
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
    showToast('Đang tạo lại cảnh quay...');
  } catch (err) {
    showToast(err.message);
  }
}

async function createSequelEpisode() {
  if (!state.activeProjectId) return;
  const customIdea = prompt('Nhập ý tưởng ngắn cho Tập tiếp theo (hoặc để trống để AI tự nối tiếp sau cú kết tập trước):', '');
  if (customIdea === null) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/sequel`, {
      method: 'POST',
      body: JSON.stringify({ idea: customIdea.trim(), duration: state.options.duration })
    });
    state.projects.unshift(p);
    state.activeProjectId = p.id;
    state.activeProject = p;
    state.lastCharsSig = '';
    state.lastShotsSig = '';
    renderProjectList();
    renderActiveProject();
    managePolling(p);
    showToast(`Đang tạo ${p.title} (giữ nguyên dàn nhân vật & chân dung)!`);
  } catch (err) {
    showToast(err.message);
  }
}

async function resumeActiveProject() {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/resume`, { method: 'POST' });
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
    showToast('Đang tiếp tục từ phần còn thiếu (giữ nguyên ảnh đã có)...');
  } catch (err) {
    showToast(err.message);
  }
}

async function importClipsZip() {
  if (!state.activeProjectId) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.zip,application/zip';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    showToast('Đang giải nén & chuẩn hóa các clip MP4 từ file ZIP...');
    try {
      const res = await fetch(`/api/projects/${state.activeProjectId}/import-clips-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.activeProject = data;
      state.lastShotsSig = '';
      renderActiveProject();
      showToast(`Đã nhập ${data.importedCount || ''} clip động! Bấm "Ghép lại video" để xuất MP4.`);
    } catch (err) {
      showToast(err.message);
    }
  };
  input.click();
}

async function animateActiveProject() {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/animate`, { method: 'POST' });
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
    showToast('Đang gửi ảnh gốc + giọng sang Colab GPU để tạo chuyển động & nhép miệng...');
  } catch (err) {
    showToast(err.message);
  }
}

async function reassembleVideo() {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/reassemble`, { method: 'POST' });
    state.activeProject = p;
    renderActiveProject();
    managePolling(p);
    showToast('Đang ghép lại video...');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteProjectById(id) {
  if (!id) return;
  try {
    await api(`/api/projects/${id}`, { method: 'DELETE' });
    if (state.activeProjectId === id) {
      state.activeProjectId = null;
      state.activeProject = null;
    }
    await loadProjects();
    showToast('Đã xóa phim.');
  } catch (err) {
    showToast(err.message);
    await loadProjects().catch(() => {});
  }
}

async function clearErrorProjects() {
  const errItems = state.projects.filter((p) => p.status === 'error');
  if (errItems.length === 0) return;
  if (!confirm(`Xóa toàn bộ ${errItems.length} phim bị lỗi?`)) return;
  try {
    for (const p of errItems) {
      await api(`/api/projects/${p.id}`, { method: 'DELETE' });
      if (state.activeProjectId === p.id) {
        state.activeProjectId = null;
        state.activeProject = null;
      }
    }
    await loadProjects();
    showToast(`Đã dọn ${errItems.length} phim lỗi.`);
  } catch (err) {
    showToast(err.message);
    await loadProjects().catch(() => {});
  }
}

async function deleteActiveProject() {
  if (!state.activeProjectId) return;
  if (!confirm('Xóa phim này và toàn bộ file video đã tạo?')) return;
  await deleteProjectById(state.activeProjectId);
}

// Shot Edit Modal
function openShotModal(shotId) {
  const s = state.activeProject?.shots?.find((x) => x.id === shotId);
  if (!s) return;
  $('#editShotId').value = s.id;
  $('#shotModalTitle').textContent = `Chỉnh sửa Cảnh ${s.orderIndex + 1}`;
  $('#editShotSub').value = s.subtitleText || '';
  $('#editShotBeat').value = s.narrativeBeat || '';
  $('#editShotMotionPrompt').value = s.motionPrompt || '';
  $('#editShotPos').value = s.speakerPosition || 'auto';
  $('#editShotEmotion').value = s.emotion || 'calm';
  $('#editShotMotion').value = s.motionEffect || 'zoom_in';
  $('#editShotSfx').value = s.sfx || 'boom';
  $('#editShotDur').value = s.durationSec || 4;
  const gSlider = $('#editShotGuidance');
  const gVal = $('#editShotGuidanceVal');
  if (gSlider && gVal) {
    if (typeof s.motionGuidance === 'number') {
      gSlider.value = s.motionGuidance;
      gSlider.dataset.isAuto = '0';
      gVal.textContent = String(s.motionGuidance);
    } else {
      gSlider.value = 4.2;
      gSlider.dataset.isAuto = '1';
      gVal.textContent = 'Tự động';
    }
  }
  const audioWrap = $('#editShotAudioWrap');
  const audioEl = $('#editShotAudio');
  if (audioWrap && audioEl) {
    if (s.voiceUrl) {
      audioEl.src = s.voiceUrl;
      audioWrap.classList.remove('hidden');
    } else {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioWrap.classList.add('hidden');
    }
  }
  $('#shotModal').classList.remove('hidden');
}

function closeShotModal() {
  const audioEl = $('#editShotAudio');
  if (audioEl) audioEl.pause();
  $('#shotModal').classList.add('hidden');
}

async function saveShotEdit(e) {
  e.preventDefault();
  const shotId = $('#editShotId').value;
  try {
      const gSlider = $('#editShotGuidance');
      const motionGuidance = gSlider && gSlider.dataset.isAuto === '0' ? Number(gSlider.value) : null;
      const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        subtitleText: $('#editShotSub').value,
        narrativeBeat: $('#editShotBeat').value,
        motionPrompt: $('#editShotMotionPrompt').value,
        speakerPosition: $('#editShotPos').value,
        emotion: $('#editShotEmotion').value,
        motionEffect: $('#editShotMotion').value,
        sfx: $('#editShotSfx').value,
        motionGuidance,
        durationSec: Number($('#editShotDur').value)
      })
    });
    state.activeProject = p;
    renderActiveProject();
    closeShotModal();
    showToast('Đã lưu cảnh! Bấm "Ghép lại video" để cập nhật MP4.');
  } catch (err) {
    showToast(err.message);
  }
}

// Settings Modal
function syncSettingsVisibility() {
  const llm = $('#sLlmProvider').value;
  const img = $('#sImageProvider').value;
  $$('[data-llm-group]').forEach((el) => {
    el.classList.toggle('hidden', el.dataset.llmGroup !== llm);
  });
  $$('[data-img-group]').forEach((el) => {
    el.classList.toggle('hidden', el.dataset.imgGroup !== img);
  });
}

async function refreshAudioAssetsList() {
  const el = $('#audioAssetsList');
  if (!el) return;
  try {
    const data = await api('/api/assets/audio');
    const bgmTxt = (data.bgm || []).length ? data.bgm.join(', ') : 'chưa có (dùng mặc định)';
    const sfxTxt = (data.sfx || []).length ? data.sfx.join(', ') : 'chưa có (dùng mặc định)';
    el.textContent = `BGM: ${bgmTxt} | SFX: ${sfxTxt}`;
  } catch {
    el.textContent = '';
  }
}

function uploadAudioAsset(kind, slot) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'audio/*,.mp3,.wav,.m4a,.ogg';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    showToast(`Đang tải ${kind.toUpperCase()} (${slot})...`);
    try {
      const res = await fetch(`/api/assets/audio?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(slot)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'audio/mpeg' },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await refreshAudioAssetsList();
      showToast(`Đã lưu ${kind.toUpperCase()}: ${data.file}!`);
    } catch (err) {
      showToast(err.message);
    }
  };
  input.click();
}

async function openSettings() {
  try {
    const s = await api('/api/settings');
    $('#sLlmProvider').value = s.llmProvider || 'gemini';
    $('#sAistudioModel').value = s.aistudioModel || 'gemini-4-hydrogen';
    api('/api/bridge/status').then((b) => {
      if (b.paused) {
        $('#bridgeStatus').textContent = 'Userscript: ⏸️ đang tạm dừng (bấm Tiếp tục trên AI Studio)';
      } else if (b.connected) {
        $('#bridgeStatus').textContent = 'Userscript: ✅ đã kết nối';
      } else {
        $('#bridgeStatus').textContent = 'Userscript: ❌ chưa kết nối (mở aistudio.google.com + bật script)';
      }
    }).catch(() => {});
    $('#sImageProvider').value = s.imageProvider || 'aistudio';
    $('#sAistudioImageModel').value = s.aistudioImageModel || 'gemini-nano-banana-3';
    $('#sStylePreset').value = s.stylePreset || 'donghua';
    $('#sImageStyle').value = s.imageStyle || STYLE_PRESET_PROMPTS.donghua;
    $('#sGeminiKey').value = s.geminiApiKey || '';
    $('#sGeminiModel').value = s.geminiModel || 'gemini-4-hydrogen';
    $('#sOpenrouterKey').value = s.openrouterApiKey || '';
    $('#sOpenrouterModel').value = s.openrouterModel || 'deepseek/deepseek-chat';
    $('#sFalKey').value = s.falApiKey || '';
    $('#sFalImageModel').value = s.falImageModel || '';
    $('#sFalVideoModel').value = s.falVideoModel || '';
    $('#sMotionUrl').value = s.motionServerUrl || '';
    $('#sMotionMode').value = s.motionMode || 'auto';
    $('#sMotionQuality').value = s.motionQuality || 'balanced';
    const quickQ = $('#quickMotionQuality');
    if (quickQ) quickQ.value = s.motionQuality || 'balanced';
    $('#sComfyUrl').value = s.comfyuiUrl || 'http://127.0.0.1:8188';
    $('#sSubBurnIn').checked = Boolean(s.subtitleBurnIn);
    $('#sSfxEnabled').checked = Boolean(s.sfxEnabled);
    $('#sTtsEnabled').checked = s.ttsEnabled !== false;
    $('#sXfadeEnabled').checked = s.xfadeEnabled !== false;
    $('#sReviewScriptFirst').checked = Boolean(s.reviewScriptFirst);
    $('#sReviewBeforeMotion').checked = Boolean(s.reviewBeforeMotion);
    const quickRev = $('#quickReviewScript');
    if (quickRev) quickRev.checked = Boolean(s.reviewScriptFirst);
    $('#sBgmVolume').value = s.bgmVolume ?? 0.25;
    $('#bgmVolVal').textContent = `${Math.round((s.bgmVolume ?? 0.25) * 100)}%`;
    $('#comfyStatus').textContent = '';
    refreshAudioAssetsList();
    syncSettingsVisibility();
    $('#settingsModal').classList.remove('hidden');
  } catch (err) {
    showToast(err.message);
  }
}

function closeSettings() {
  $('#settingsModal').classList.add('hidden');
}

async function saveSettingsForm(e) {
  e.preventDefault();
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        llmProvider: $('#sLlmProvider').value,
        aistudioModel: $('#sAistudioModel').value.trim(),
        imageProvider: $('#sImageProvider').value,
        aistudioImageModel: $('#sAistudioImageModel').value.trim(),
        stylePreset: $('#sStylePreset').value,
        imageStyle: $('#sImageStyle').value.trim(),
        geminiApiKey: $('#sGeminiKey').value.trim(),
        geminiModel: $('#sGeminiModel').value.trim(),
        openrouterApiKey: $('#sOpenrouterKey').value.trim(),
        openrouterModel: $('#sOpenrouterModel').value.trim(),
        falApiKey: $('#sFalKey').value.trim(),
        falImageModel: $('#sFalImageModel').value.trim(),
        falVideoModel: $('#sFalVideoModel').value.trim(),
        motionServerUrl: $('#sMotionUrl').value.trim(),
        motionMode: $('#sMotionMode').value,
        motionQuality: $('#sMotionQuality').value,
        comfyuiUrl: $('#sComfyUrl').value.trim(),
        subtitleBurnIn: $('#sSubBurnIn').checked,
        sfxEnabled: $('#sSfxEnabled').checked,
        ttsEnabled: $('#sTtsEnabled').checked,
        xfadeEnabled: $('#sXfadeEnabled').checked,
        reviewScriptFirst: $('#sReviewScriptFirst').checked,
        reviewBeforeMotion: $('#sReviewBeforeMotion').checked,
        bgmVolume: Number($('#sBgmVolume').value)
      })
    });
    closeSettings();
    const quickQ = $('#quickMotionQuality');
    if (quickQ) quickQ.value = $('#sMotionQuality').value;
    const quickRev = $('#quickReviewScript');
    if (quickRev) quickRev.checked = $('#sReviewScriptFirst').checked;
    showToast('Đã lưu cài đặt!');
  } catch (err) {
    showToast(err.message);
  }
}

async function pingMotion() {
  const url = $('#sMotionUrl').value.trim();
  if (!url) {
    $('#motionStatus').textContent = 'Chưa nhập URL Worker.';
    return;
  }
  $('#motionStatus').textContent = 'Đang kiểm tra kết nối Motion/Lip-Sync Worker...';
  try {
    const res = await api(`/api/motion/ping?url=${encodeURIComponent(url)}`);
    if (res.reachable) {
      const caps = (res.capabilities || []).join(', ') || 'ready';
      const lip = res.lipsyncEngine ? ` · LipSync: ${res.lipsyncEngine}` : '';
      $('#motionStatus').textContent = `✅ Kết nối thành công! (${res.gpu || 'GPU'}${lip} · ${caps})`;
    } else {
      $('#motionStatus').textContent = `❌ Chưa kết nối được (${res.error || res.status})`;
    }
  } catch (err) {
    $('#motionStatus').textContent = `❌ ${err.message}`;
  }
}

async function pingComfy() {
  const url = $('#sComfyUrl').value.trim();
  $('#comfyStatus').textContent = 'Đang kiểm tra kết nối...';
  try {
    const res = await api(`/api/comfyui/ping?url=${encodeURIComponent(url)}`);
    $('#comfyStatus').textContent = res.reachable
      ? '✅ Kết nối ComfyUI thành công!'
      : `❌ Chưa kết nối được (${res.error || res.status})`;
  } catch (err) {
    $('#comfyStatus').textContent = `❌ ${err.message}`;
  }
}

// Init
function init() {
  bindOptionChips();
  syncModePill();
  $('#createBtn').addEventListener('click', createProject);
  $('#newProjectBtn').addEventListener('click', () => {
    $('#ideaInput').focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('#clearErrorsBtn').addEventListener('click', clearErrorProjects);
  $('#approveScriptBtn').addEventListener('click', resumeActiveProject);
  $('#resumeProjectBtn').addEventListener('click', resumeActiveProject);
  $('#sequelProjectBtn').addEventListener('click', createSequelEpisode);
  $('#deleteProjectBtn').addEventListener('click', deleteActiveProject);
  $('#animateProjectBtn').addEventListener('click', animateActiveProject);
  $('#importPackBtn').addEventListener('click', importClipsZip);
  $('#reassembleBtn').addEventListener('click', reassembleVideo);

  $('#openSettingsBtn').addEventListener('click', openSettings);
  $('#closeSettingsBtn').addEventListener('click', closeSettings);
  $('#cancelSettingsBtn').addEventListener('click', closeSettings);
  $('#settingsForm').addEventListener('submit', saveSettingsForm);
  $('#sLlmProvider').addEventListener('change', syncSettingsVisibility);
  $('#sImageProvider').addEventListener('change', syncSettingsVisibility);
  $('#sStylePreset').addEventListener('change', (e) => {
    const val = STYLE_PRESET_PROMPTS[e.target.value];
    if (val) $('#sImageStyle').value = val;
  });
  $('#pingMotionBtn').addEventListener('click', pingMotion);
  $('#pingComfyBtn').addEventListener('click', pingComfy);
  $('#uploadBgmBtn')?.addEventListener('click', () => uploadAudioAsset('bgm', $('#bgmSlot').value));
  $('#uploadSfxBtn')?.addEventListener('click', () => uploadAudioAsset('sfx', $('#sfxSlot').value));
  const gSlider = $('#editShotGuidance');
  const gVal = $('#editShotGuidanceVal');
  if (gSlider && gVal) {
    gSlider.addEventListener('input', () => {
      gSlider.dataset.isAuto = '0';
      gVal.textContent = gSlider.value;
    });
    $('#resetShotGuidanceBtn')?.addEventListener('click', () => {
      gSlider.value = 4.2;
      gSlider.dataset.isAuto = '1';
      gVal.textContent = 'Tự động';
    });
  }
  $('#sBgmVolume').addEventListener('input', (e) => {
    $('#bgmVolVal').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });

  $('#closeShotModalBtn').addEventListener('click', closeShotModal);
  $('#cancelShotBtn').addEventListener('click', closeShotModal);
  $('#shotForm').addEventListener('submit', saveShotEdit);

  const quickQ = $('#quickMotionQuality');
  if (quickQ) {
    quickQ.addEventListener('change', async () => {
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ motionQuality: quickQ.value })
        });
        const label = quickQ.options[quickQ.selectedIndex]?.text || quickQ.value;
        showToast(`Đã đổi preset render: ${label}`);
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  const quickRev = $('#quickReviewScript');
  if (quickRev) {
    quickRev.addEventListener('change', async () => {
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ reviewScriptFirst: quickRev.checked })
        });
        showToast(quickRev.checked ? 'Đã bật: Duyệt kịch bản trước khi vẽ ảnh & render GPU' : 'Đã tắt duyệt kịch bản (chạy tự động 1 mạch)');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  checkHealth();
  api('/api/settings').then((s) => {
    if (!s) return;
    if (quickQ && s.motionQuality) quickQ.value = s.motionQuality;
    if (quickRev) quickRev.checked = Boolean(s.reviewScriptFirst);
    // Tự đồng bộ chế độ/thể loại/thời lượng mặc định từ settings để F5 không bị rơi về "Demo miễn phí"
    const defaults = {
      mode: s.mode || 'api',
      style: s.defaultStyle || 'drama',
      duration: Number(s.defaultDuration) || 20,
      dialogueLang: s.defaultDialogueLang || 'vi'
    };
    for (const [group, val] of Object.entries(defaults)) {
      const row = document.querySelector(`.chip-row[data-group="${group}"]`);
      if (!row) continue;
      const targetBtn = row.querySelector(`.chip[data-value="${val}"]`);
      if (targetBtn) {
        row.querySelectorAll('.chip').forEach((b) => b.classList.remove('active'));
        targetBtn.classList.add('active');
        state.options[group] = group === 'duration' ? Number(val) : val;
      }
    }
    syncModePill();
  }).catch(() => {});
  loadProjects();
}

init();
