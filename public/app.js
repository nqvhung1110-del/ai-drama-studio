const state = {
  options: {
    duration: 20,
    style: 'drama',
    visualPreset: 'donghua',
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
  donghua: 'exquisite Chinese 3D donghua CG render, Guofeng 3D animation movie quality, Unreal Engine 5 cinematic rendering, breathtakingly handsome and gorgeous stylized East Asian character design, flawless luminous porcelain skin with soft subsurface scattering, expressive phoenix-shaped jewel-like eyes, ultra-fine flowing silky hair strands, ethereal cinematic volumetric rim lighting, shallow depth of field',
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
        if (group === 'visualPreset') {
          api('/api/settings', {
            method: 'PUT',
            body: JSON.stringify({ stylePreset: btn.dataset.value })
          }).catch(() => {});
        }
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
              <span>${p.actualDuration ? `${p.actualDuration}s` : (p.duration === 0 ? 'Tự do' : `${p.duration}s`)}</span>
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
  const styleTag = p.visualProfileLabel ? ` [🎨 ${p.visualProfileLabel}]` : '';
  $('#projLogline').textContent = `${p.logline || p.idea || ''}${styleTag}`;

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
    // Hiện nút "▶ Tiếp tục vẽ dở" cả khi bị lỗi lẫn khi máy reset/tắt CMD giữa chừng (status=running/queued nhưng !isRunning)
    const canResume = !p.isRunning && ['error', 'running', 'queued'].includes(p.status) && ((p.characters && p.characters.length > 0) || (p.shots && p.shots.length > 0));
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
            <div style="flex:1;min-width:0;">
              <div class="char-name">${escapeHtml(c.name)}</div>
              <div class="char-role">${escapeHtml(c.role)}</div>
              <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">
                <button type="button" class="btn btn-secondary btn-sm btn-upload-avatar" data-char-id="${escapeHtml(c.id)}" data-char-name="${escapeHtml(c.name)}" style="padding:2px 6px;font-size:10.5px;" title="Tải ảnh chân dung mẫu từ máy tính cho riêng nhân vật này">📷 Ảnh</button>
                <button type="button" class="btn btn-secondary btn-sm btn-pick-cast" data-char-id="${escapeHtml(c.id)}" data-char-name="${escapeHtml(c.name)}" style="padding:2px 6px;font-size:10.5px;" title="Chọn tùy chọn 1 gương mặt đã lưu trong Kho mặt dùng chung">📚 Kho mặt</button>
                ${c.avatarUrl ? `<button type="button" class="btn btn-secondary btn-sm btn-save-cast" data-char-id="${escapeHtml(c.id)}" data-char-name="${escapeHtml(c.name)}" data-char-gender="${escapeHtml(c.gender || 'female')}" style="padding:2px 6px;font-size:10.5px;" title="Lưu khuôn mặt đẹp này vào Kho dùng chung để tái sử dụng khi cần">💾 Lưu</button>` : ''}
              </div>
            </div>
          </div>`
        )
        .join('');
      $('#characterList').querySelectorAll('.btn-upload-avatar').forEach((btn) => {
        btn.addEventListener('click', () => uploadCharacterAvatar(btn.dataset.charId, btn.dataset.charName));
      });
      $('#characterList').querySelectorAll('.btn-pick-cast').forEach((btn) => {
        btn.addEventListener('click', () => openCastLibraryModal(btn.dataset.charId, btn.dataset.charName));
      });
      $('#characterList').querySelectorAll('.btn-save-cast').forEach((btn) => {
        btn.addEventListener('click', () => saveCharacterToCastLibrary(btn.dataset.charId, btn.dataset.charName, btn.dataset.charGender));
      });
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
      shots.map((s) => [s.id, s.imageUrl || '', s.clipUrl || '', s.voiceUrl || '', s.durationSec, s.takeNumber, s.cameraType, s.motionEffect, s.subtitleText, s.narrativeBeat || '', s.visualNoteVi || '', s.motionNoteVi || '', s.speakerPosition || '', s.emotion || '', s.motionGuidance ?? 'auto', s.status, Boolean(s.motionApplied), s.motionError || ''])
    ]);
    if (shotsSig !== state.lastShotsSig) {
      state.lastShotsSig = shotsSig;
      $('#shotGrid').innerHTML = shots
        .map((s, idx) => {
          const disabled = p.isRunning ? 'disabled' : '';
          const posTag = s.speakerPosition && s.speakerPosition !== 'auto' ? ` · 🎯 ${s.speakerPosition}` : '';
          const beatHtml = s.narrativeBeat ? `<div class="muted small" style="font-size:11px;margin:2px 0 4px;line-height:1.3;">${escapeHtml(s.narrativeBeat)}</div>` : '';
          const playOverlay = s.clipUrl
            ? `<button type="button" class="btn-play-clip" data-clip="${escapeHtml(s.clipUrl)}" title="Bấm để so sánh nhanh Ảnh gốc ⇄ Video động" style="position:absolute;right:8px;bottom:8px;padding:4px 9px;border-radius:999px;border:1px solid rgba(255,255,255,.38);background:rgba(15,23,42,.86);color:#fff;font-size:11px;font-weight:700;cursor:pointer;">🎬 So sánh Video</button>`
            : '';
          const voiceBtn = s.voiceUrl
            ? `<button type="button" class="btn btn-secondary btn-sm btn-play-voice" data-voice="${escapeHtml(s.voiceUrl)}" title="Nghe thử giọng cảnh này">🔊 Giọng</button>`
            : '';
          const dlClipBtn = s.clipUrl
            ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(s.clipUrl)}" download="canh_${idx + 1}.mp4" title="Tải riêng clip MP4 cảnh này để bạn tự ghép ngoài">⬇ Clip</a>`
            : '';
          const subDisplay = s.subtitleText
            ? escapeHtml(s.subtitleText)
            : '<span class="muted" style="font-style:italic;">(Cảnh diễn xuất / bối cảnh không thoại · thuần I2V)</span>';
          const hasCustomCfg = typeof s.motionGuidance === 'number';
          const cfgVal = hasCustomCfg ? s.motionGuidance : 4.2;
          const cfgLabel = hasCustomCfg ? String(cfgVal) : 'Auto';
          return `
          <div class="shot-card">
            <div class="shot-thumb-wrap" style="position:relative;">
              ${s.imageUrl ? `<img src="${escapeHtml(s.imageUrl)}" alt="Cảnh ${idx + 1}" />` : ''}
              <span class="shot-badge">Cảnh ${idx + 1} · ${s.durationSec}s${s.takeNumber > 1 ? ` · T${s.takeNumber}` : ''}</span>
              <div style="position:absolute;right:6px;top:6px;display:flex;gap:3px;">
                <button type="button" class="btn-move-shot" data-id="${escapeHtml(s.id)}" data-dir="up" ${disabled || idx === 0 ? 'disabled' : ''} title="Chuyển cảnh lên trước" style="padding:2px 5px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(15,23,42,.78);color:#e2e8f0;font-size:10px;cursor:pointer;">⬆</button>
                <button type="button" class="btn-move-shot" data-id="${escapeHtml(s.id)}" data-dir="down" ${disabled || idx === shots.length - 1 ? 'disabled' : ''} title="Chuyển cảnh xuống sau" style="padding:2px 5px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(15,23,42,.78);color:#e2e8f0;font-size:10px;cursor:pointer;">⬇</button>
                <button type="button" class="btn-insert-shot" data-id="${escapeHtml(s.id)}" ${disabled} title="Chèn thêm 1 cảnh ngay sau cảnh này" style="padding:2px 5px;border-radius:6px;border:1px solid rgba(56,189,248,.45);background:rgba(15,23,42,.78);color:#38bdf8;font-size:10px;cursor:pointer;">➕</button>
                <button type="button" class="btn-del-shot" data-id="${escapeHtml(s.id)}" ${disabled || shots.length <= 1 ? 'disabled' : ''} title="Xóa cảnh này" style="padding:2px 5px;border-radius:6px;border:1px solid rgba(248,113,113,.45);background:rgba(15,23,42,.78);color:#f87171;font-size:10px;cursor:pointer;">✕</button>
              </div>
              ${playOverlay}
            </div>
            <div class="shot-body">
              <div class="shot-meta">${escapeHtml(s.cameraType)} · ${escapeHtml(s.motionEffect)}${posTag} ${s.motionApplied ? '<span style="color:#4ade80;font-weight:700;">· 🎬 Video AI</span>' : (s.motionError ? `<span style="color:#f87171;font-weight:700;" title="${escapeHtml(s.motionError)}">· ⚠️ Lỗi AI (Ken Burns)</span>` : '<span style="color:#fbbf24;">· Ảnh tĩnh</span>')}</div>
              ${beatHtml}
              <div class="shot-sub">${subDisplay}</div>
              <div class="shot-quick-cfg" style="display:flex;align-items:center;gap:6px;margin:6px 0 4px;font-size:11px;color:var(--muted);">
                <span title="Độ bám khuôn mặt vs lực diễn Wan2.1 (thấp = êm, cao = diễn mạnh)">CFG:</span>
                <input type="range" class="shot-cfg-slider" data-id="${escapeHtml(s.id)}" min="3.0" max="6.0" step="0.2" value="${cfgVal}" ${disabled} style="flex:1;height:4px;cursor:pointer;" />
                <span class="shot-cfg-val" style="min-width:28px;text-align:right;font-weight:700;color:#e2e8f0;">${cfgLabel}</span>
              </div>
              <div class="shot-actions">
                ${voiceBtn}
                ${dlClipBtn}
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
            btn.textContent = '🎬 So sánh Video';
            btn.style.background = 'rgba(15,23,42,.86)';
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
          btn.textContent = '🖼 Về Ảnh gốc';
          btn.style.background = 'rgba(22,163,74,.9)';
        });
      });
      $$('.shot-cfg-slider').forEach((slider) => {
        const valEl = slider.parentElement?.querySelector('.shot-cfg-val');
        slider.addEventListener('input', () => {
          if (valEl) valEl.textContent = slider.value;
        });
        slider.addEventListener('change', async () => {
          const shotId = slider.dataset.id;
          const nextCfg = Number(slider.value);
          try {
            const updated = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}`, {
              method: 'PATCH',
              body: JSON.stringify({ motionGuidance: nextCfg })
            });
            state.activeProject = updated;
            // Cập nhật chữ ký nền để không hủy video đang mở trên thẻ cảnh
            state.lastShotsSig = JSON.stringify([
              Boolean(updated.isRunning),
              (updated.shots || []).map((s) => [s.id, s.imageUrl || '', s.clipUrl || '', s.voiceUrl || '', s.durationSec, s.takeNumber, s.cameraType, s.motionEffect, s.subtitleText, s.narrativeBeat || '', s.visualNoteVi || '', s.motionNoteVi || '', s.speakerPosition || '', s.emotion || '', s.motionGuidance ?? 'auto', s.status, Boolean(s.motionApplied), s.motionError || ''])
            ]);
            showToast(`Đã lưu CFG=${nextCfg} cho cảnh! Bấm "🎬 Động lại" để render lại chuyển động.`);
          } catch (err) {
            showToast(err.message);
          }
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
      $$('.btn-move-shot').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          moveShot(btn.dataset.id, btn.dataset.dir);
        });
      });
      $$('.btn-insert-shot').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          addShotAfter(btn.dataset.id);
        });
      });
      $$('.btn-del-shot').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          deleteShot(btn.dataset.id);
        });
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

function splitLongChapterClient(text, maxPartChars = 3800) {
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
  if (parts.length > 1 && parts[parts.length - 1].length < 800) {
    parts[parts.length - 2] = `${parts[parts.length - 2]}\n\n${parts.pop()}`;
  }
  return parts;
}

let castLibraryTarget = { charId: null, charName: '' };
let mergeCandidateList = [];

async function saveCharacterToCastLibrary(charId, charName, gender = 'female') {
  if (!state.activeProjectId || !charId) return;
  try {
    await api('/api/cast-library/from-character', {
      method: 'POST',
      body: JSON.stringify({
        projectId: state.activeProjectId,
        charId,
        name: charName,
        gender
      })
    });
    showToast(`💾 Đã lưu ảnh mặt "${charName}" vào Kho mặt dùng chung!`);
  } catch (err) {
    showToast(err.message);
  }
}

async function renderCastLibraryGrid() {
  const grid = $('#castLibraryGrid');
  if (!grid) return;
  grid.innerHTML = '<div class="muted small">Đang tải kho mặt...</div>';
  try {
    const data = await api('/api/cast-library');
    const items = data.items || [];
    if (items.length === 0) {
      grid.innerHTML = '<div class="muted small" style="grid-column:1/-1;padding:12px 0;">Kho mặt đang trống. Bấm "➕ Thêm ảnh vào kho" hoặc bấm "💾 Lưu" trên nhân vật đẹp bất kỳ!</div>';
      return;
    }
    grid.innerHTML = items
      .map(
        (it) => `
        <div style="border:1px solid rgba(148,163,184,0.25);border-radius:10px;padding:6px;background:rgba(15,23,42,0.65);display:flex;flex-direction:column;gap:5px;">
          <img src="${escapeHtml(it.imageUrl)}" alt="${escapeHtml(it.name)}" style="width:100%;aspect-ratio:3/4;object-fit:cover;border-radius:7px;" />
          <div style="font-size:11.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.name)}</div>
          <div style="display:flex;gap:4px;">
            <button type="button" class="btn btn-primary btn-sm btn-apply-cast-item" data-cast-id="${escapeHtml(it.id)}" style="flex:1;padding:3px 4px;font-size:10.5px;">Chọn mặt này</button>
            <button type="button" class="btn btn-secondary btn-sm btn-del-cast-item" data-cast-id="${escapeHtml(it.id)}" style="padding:3px 6px;font-size:10.5px;" title="Xóa khỏi kho">✕</button>
          </div>
        </div>`
      )
      .join('');
    grid.querySelectorAll('.btn-apply-cast-item').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.activeProjectId || !castLibraryTarget.charId) return;
        btn.disabled = true;
        try {
          const updated = await api(
            `/api/projects/${state.activeProjectId}/characters/${encodeURIComponent(castLibraryTarget.charId)}/apply-cast`,
            { method: 'POST', body: JSON.stringify({ castId: btn.dataset.castId }) }
          );
          state.activeProject = updated;
          state.lastCharsSig = '';
          renderActiveProject();
          $('#castLibraryModal').classList.add('hidden');
          showToast(`✅ Đã gắn ảnh mặt từ Kho cho ${castLibraryTarget.charName}!`);
        } catch (err) {
          btn.disabled = false;
          showToast(err.message);
        }
      });
    });
    grid.querySelectorAll('.btn-del-cast-item').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/cast-library/${encodeURIComponent(btn.dataset.castId)}`, { method: 'DELETE' });
          await renderCastLibraryGrid();
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="muted small">${escapeHtml(err.message)}</div>`;
  }
}

function openCastLibraryModal(charId, charName = 'nhân vật') {
  castLibraryTarget = { charId, charName };
  $('#castLibraryTitle').textContent = `📚 Chọn mặt cho: ${charName}`;
  $('#castLibraryModal').classList.remove('hidden');
  renderCastLibraryGrid();
}

function uploadNewCastLibraryFace() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const label = ($('#castUploadName')?.value || '').trim() || file.name.replace(/\.[^.]+$/, '');
    try {
      const res = await fetch(`/api/cast-library/upload?name=${encodeURIComponent(label)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if ($('#castUploadName')) $('#castUploadName').value = '';
      await renderCastLibraryGrid();
      showToast(`✅ Đã thêm "${data.name}" vào Kho mặt!`);
    } catch (err) {
      showToast(err.message);
    }
  };
  input.click();
}

function renderMergeEpisodeList() {
  const box = $('#mergeEpisodeList');
  if (!box) return;
  if (mergeCandidateList.length === 0) {
    box.innerHTML = '<div class="muted small">Chưa có tập phim nào hoàn thành (có video final.mp4) để ghép.</div>';
    return;
  }
  box.innerHTML = mergeCandidateList
    .map(
      (ep, i) => `
      <div style="display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;border:1px solid rgba(148,163,184,0.22);background:rgba(15,23,42,0.65);">
        <input type="checkbox" class="merge-ep-chk" data-idx="${i}" ${ep.checked ? 'checked' : ''} />
        <div style="flex:1;min-width:0;">
          <div style="font-size:12.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(ep.title)}</div>
          <div class="muted small" style="font-size:11px;">${ep.actualDuration || ep.duration || 0}s</div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm btn-merge-up" data-idx="${i}" style="padding:2px 6px;" ${i === 0 ? 'disabled' : ''}>⬆</button>
        <button type="button" class="btn btn-secondary btn-sm btn-merge-down" data-idx="${i}" style="padding:2px 6px;" ${i === mergeCandidateList.length - 1 ? 'disabled' : ''}>⬇</button>
      </div>`
    )
    .join('');

  box.querySelectorAll('.merge-ep-chk').forEach((chk) => {
    chk.addEventListener('change', () => {
      mergeCandidateList[Number(chk.dataset.idx)].checked = chk.checked;
    });
  });
  box.querySelectorAll('.btn-merge-up').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (idx > 0) {
        [mergeCandidateList[idx - 1], mergeCandidateList[idx]] = [mergeCandidateList[idx], mergeCandidateList[idx - 1]];
        renderMergeEpisodeList();
      }
    });
  });
  box.querySelectorAll('.btn-merge-down').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (idx < mergeCandidateList.length - 1) {
        [mergeCandidateList[idx + 1], mergeCandidateList[idx]] = [mergeCandidateList[idx], mergeCandidateList[idx + 1]];
        renderMergeEpisodeList();
      }
    });
  });
}

function openMergeEpisodesModal() {
  const ready = (state.projects || []).filter((p) => p.outputVideoUrl);
  mergeCandidateList = ready.map((p, i) => ({
    id: p.id,
    title: p.title,
    duration: p.duration,
    actualDuration: p.actualDuration,
    checked: i < 2
  }));
  if ($('#mergeTitleInput')) $('#mergeTitleInput').value = '';
  renderMergeEpisodeList();
  $('#mergeEpisodesModal').classList.remove('hidden');
}

async function confirmMergeEpisodes() {
  const pickedIds = mergeCandidateList.filter((e) => e.checked).map((e) => e.id);
  if (pickedIds.length < 2) {
    showToast('Hãy tích chọn ít nhất 2 tập phim đã hoàn thành để ghép nhé!');
    return;
  }
  const btn = $('#confirmMergeEpisodesBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Đang ghép MP4 + SRT...';
  try {
    const merged = await api('/api/projects/merge', {
      method: 'POST',
      body: JSON.stringify({
        projectIds: pickedIds,
        title: ($('#mergeTitleInput')?.value || '').trim()
      })
    });
    $('#mergeEpisodesModal').classList.add('hidden');
    await loadProjects();
    if (merged?.id) selectProject(merged.id);
    showToast(`🎉 Đã ghép xong ${pickedIds.length} tập thành 1 phim dài (${merged.actualDuration}s)!`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🎬 Ghép thành 1 phim dài';
  }
}

async function uploadCharacterAvatar(charId, charName = 'nhân vật') {
  if (!state.activeProjectId || !charId) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    showToast(`Đang tải ảnh mặt mẫu cho ${charName}...`);
    try {
      const res = await fetch(`/api/projects/${state.activeProjectId}/characters/${encodeURIComponent(charId)}/avatar`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.activeProject = data;
      state.lastCharsSig = '';
      renderActiveProject();
      showToast(`✅ Đã khóa ảnh mặt gốc cho ${charName}! Bấm "Duyệt xong" hoặc "Vẽ lại" để áp dụng.`);
    } catch (err) {
      showToast(err.message);
    }
  };
  input.click();
}

function openStoryJsonPicker() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const turns = (Array.isArray(data?.turns) ? data.turns : []).filter(
        (t) => t && t.role !== 'user' && String(t.narrative || t.content || t.text || '').trim().length > 30
      );
      if (turns.length === 0) {
        showToast('File JSON này không có chương truyện nào (cần file *_Save.json từ App Viết Truyện).');
        return;
      }
      const encyc = Array.isArray(data?.encyclopedia) ? data.encyclopedia : [];
      const title = data?.session?.customTitle || file.name.replace(/\.json$/i, '');
      const activeCastProj = state.activeProject && Array.isArray(state.activeProject.characters) && state.activeProject.characters.length > 0
        ? state.activeProject
        : null;
      $('#storyImportTitle').textContent = `📖 ${title}`;
      $('#storyImportMeta').textContent = `Tìm thấy ${turns.length} chương truyện & ${encyc.length} hồ sơ Wiki. Chương dài tự động chia thành nhiều Phần (~3.8k ký tự/phần) để giữ trọn 100% nội dung không bị cắt cụt:`;
      const listEl = $('#storyTurnList');
      listEl.innerHTML = turns
        .map((t, i) => {
          const raw = String(t.narrative || t.content || t.text || '').replace(/\*\*([^*]+)\*\*/g, '$1').trim();
          const parts = splitLongChapterClient(raw, 3800);
          const firstLine = raw.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || `Chương ${t.chapterNumber || i + 1}`;
          const preview = raw.slice(0, 150).replace(/\s+/g, ' ');
          const charLenTag = parts.length > 1
            ? `<span style="font-size:11px;color:#fbbf24;font-weight:600;">📚 Chương dài (${(raw.length / 1000).toFixed(1)}k kt → tự chia ${parts.length} phần)</span>`
            : `<span style="font-size:11px;color:#94a3b8;">${raw.length} ký tự · 1 tập trọn vẹn</span>`;
          const partBtns = parts.length > 1
            ? parts.map((_, pIdx) => `<button type="button" class="btn btn-primary btn-sm btn-pick-turn" data-idx="${i}" data-part="${pIdx}">🎬 Phần ${pIdx + 1}/${parts.length}</button>`).join('')
            : `<button type="button" class="btn btn-primary btn-sm btn-pick-turn" data-idx="${i}" data-part="0">🎬 Chuyển chương này thành phim</button>`;
          return `
            <div style="padding:10px;border-radius:10px;border:1px solid rgba(148,163,184,0.22);background:rgba(15,23,42,0.65);display:flex;flex-direction:column;gap:6px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div style="font-weight:700;font-size:13px;">${escapeHtml(firstLine.slice(0, 75))}</div>
                ${charLenTag}
              </div>
              <div class="muted small" style="font-size:11.5px;line-height:1.35;">${escapeHtml(preview)}...</div>
              <div style="display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap;">
                ${partBtns}
              </div>
            </div>`;
        })
        .join('');

      listEl.querySelectorAll('.btn-pick-turn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const picked = turns[Number(btn.dataset.idx)];
          const partIndex = Number(btn.dataset.part) || 0;
          const origLabel = btn.textContent;
          btn.disabled = true;
          btn.textContent = '⏳ Đang chuyển thể...';
          try {
            const res = await api('/api/import-story-turn', {
              method: 'POST',
              body: JSON.stringify({
                session: data.session || {},
                turn: picked,
                encyclopedia: encyc,
                partIndex,
                visualPreset: state.options.visualPreset || 'donghua',
                parentProjectId: partIndex > 0 && activeCastProj ? activeCastProj.id : undefined,
                duration: 0,
                mode: state.options.mode === 'mock' ? 'api' : state.options.mode
              })
            });
            $('#storyImportModal').classList.add('hidden');
            await loadProjects();
            if (res.project?.id) selectProject(res.project.id);
            const partMsg = res.totalParts > 1 ? ` (Phần ${res.partIndex + 1}/${res.totalParts})` : '';
            showToast(`✅ Đã nhập chương truyện${partMsg} + hồ sơ Wiki thành công!`);
          } catch (err) {
            btn.disabled = false;
            btn.textContent = origLabel;
            showToast(err.message);
          }
        });
      });

      $('#storyImportModal').classList.remove('hidden');
    } catch (err) {
      showToast(`Không đọc được file JSON: ${err.message}`);
    }
  };
  input.click();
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

async function addShotAfter(afterShotId = null) {
  if (!state.activeProjectId) return;
  const visualNoteVi = prompt('Nhập mô tả bối cảnh / tư thế cảnh mới bằng TIẾNG VIỆT (để trống dùng cảnh phản ứng mặc định):', '');
  if (visualNoteVi === null) return;
  const subtitleText = prompt('Nhập lời thoại tiếng Việt cho cảnh này (để trống = cảnh diễn xuất im lặng thuần I2V):', '');
  if (subtitleText === null) return;
  try {
    showToast('Đang thêm cảnh mới & dịch sang tiếng Anh điện ảnh...');
    const p = await api(`/api/projects/${state.activeProjectId}/shots`, {
      method: 'POST',
      body: JSON.stringify({
        afterShotId: afterShotId || undefined,
        visualNoteVi: visualNoteVi.trim() || undefined,
        subtitleText: subtitleText.trim()
      })
    });
    state.activeProject = p;
    renderActiveProject();
    showToast('✅ Đã chèn cảnh mới! Bấm ✏️ Sửa nếu muốn tinh chỉnh thêm.');
  } catch (err) {
    showToast(err.message);
  }
}

async function moveShot(shotId, direction) {
  if (!state.activeProjectId) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}/move`, {
      method: 'POST',
      body: JSON.stringify({ direction })
    });
    state.activeProject = p;
    renderActiveProject();
    showToast('Đã đổi thứ tự cảnh! Bấm "Ghép lại video" để cập nhật MP4.');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteShot(shotId) {
  if (!state.activeProjectId) return;
  if (!confirm('Xóa cảnh này khỏi kịch bản?')) return;
  try {
    const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}`, { method: 'DELETE' });
    state.activeProject = p;
    renderActiveProject();
    showToast('Đã xóa cảnh khỏi kịch bản.');
  } catch (err) {
    showToast(err.message);
  }
}

async function cleanupActiveProject() {
  if (!state.activeProjectId) return;
  try {
    const res = await api(`/api/projects/${state.activeProjectId}/cleanup`, { method: 'POST' });
    if (res.deletedCount > 0) {
      showToast(`🧹 Đã dọn ${res.deletedCount} file thừa (giải phóng ${res.freedMB} MB) — giữ nguyên phim & ảnh gốc!`);
    } else {
      showToast('✨ Thư mục phim đã gọn sạch, không có file thừa!');
    }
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
  $('#editShotVisualVi').value = s.visualNoteVi || s.narrativeBeat || '';
  $('#editShotMotionVi').value = s.motionNoteVi || '';
  $('#editShotBeat').value = s.narrativeBeat || '';
  $('#editShotVisualPrompt').value = s.visualPrompt || '';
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
      const submitBtn = e.target.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      const p = await api(`/api/projects/${state.activeProjectId}/shots/${shotId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        subtitleText: $('#editShotSub').value,
        visualNoteVi: $('#editShotVisualVi').value,
        motionNoteVi: $('#editShotMotionVi').value,
        narrativeBeat: $('#editShotBeat').value,
        visualPrompt: $('#editShotVisualPrompt').value,
        motionPrompt: $('#editShotMotionPrompt').value,
        speakerPosition: $('#editShotPos').value,
        emotion: $('#editShotEmotion').value,
        motionEffect: $('#editShotMotion').value,
        sfx: $('#editShotSfx').value,
        motionGuidance,
        durationSec: Number($('#editShotDur').value)
      })
    });
    if (submitBtn) submitBtn.disabled = false;
    state.activeProject = p;
    renderActiveProject();
    closeShotModal();
    const trNote = p.translatedBy ? ' (AI đã tự dịch tiếng Việt → tiếng Anh điện ảnh!)' : '';
    showToast(`Đã lưu cảnh${trNote} Bấm 🔄 Vẽ lại hoặc 🎬 Động lại để áp dụng.`);
  } catch (err) {
    const submitBtn = e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = false;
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
    const groups = String(el.dataset.imgGroup || '').split(',').map((s) => s.trim());
    el.classList.toggle('hidden', !groups.includes(img));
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
    $('#sForgeUrl').value = s.forgeUrl || 'http://127.0.0.1:7862';
    $('#sForgeCheckpoint').value = s.forgeCheckpoint || 'RealVisXL_V5.0_fp16.safetensors';
    $('#sForgeUseDmd2').checked = s.forgeUseDmd2 === true;
    $('#sForgeEnablePag').checked = s.forgeEnablePag !== false;
    $('#sForgeEnableAdetailer').checked = s.forgeEnableAdetailer !== false;
    $('#sForgeEnableHandFix').checked = s.forgeEnableHandFix !== false;
    $('#sForgeEnableIpAdapter').checked = s.forgeEnableIpAdapter !== false;
    $('#sForgeDualIpAdapter').checked = s.forgeDualIpAdapter !== false;
    $('#sForgeHiresCloseup').checked = s.forgeHiresCloseup !== false;
    $('#sForgeSeedLock').checked = s.forgeSeedLock !== false;
    $('#sForgeAutoStyle').checked = s.forgeAutoStyleFromIdea !== false;
    $('#sForgeAutoQualityCheck').checked = s.forgeAutoQualityCheck !== false;
    $('#sForgeShotContinuity').checked = s.forgeShotContinuity === true;
    const ipW = s.forgeIpAdapterWeight ?? 0.65;
    $('#sForgeIpWeight').value = ipW;
    $('#forgeIpWeightVal').textContent = String(ipW);
    $('#forgeStatus').textContent = 'Chạy D:\\Forge\\Start-Forge-Drama.bat để mở Forge ở cổng 7862 (không đụng cổng 7860).';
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
        forgeUrl: $('#sForgeUrl').value.trim(),
        forgeCheckpoint: $('#sForgeCheckpoint').value.trim(),
        forgeUseDmd2: $('#sForgeUseDmd2').checked,
        forgeEnablePag: $('#sForgeEnablePag').checked,
        forgeEnableAdetailer: $('#sForgeEnableAdetailer').checked,
        forgeEnableHandFix: $('#sForgeEnableHandFix').checked,
        forgeEnableIpAdapter: $('#sForgeEnableIpAdapter').checked,
        forgeDualIpAdapter: $('#sForgeDualIpAdapter').checked,
        forgeHiresCloseup: $('#sForgeHiresCloseup').checked,
        forgeSeedLock: $('#sForgeSeedLock').checked,
        forgeAutoStyleFromIdea: $('#sForgeAutoStyle').checked,
        forgeAutoQualityCheck: $('#sForgeAutoQualityCheck').checked,
        forgeShotContinuity: $('#sForgeShotContinuity').checked,
        forgeIpAdapterWeight: Number($('#sForgeIpWeight').value),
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

async function pingForge() {
  const url = $('#sForgeUrl').value.trim();
  $('#forgeStatus').textContent = 'Đang kiểm tra kết nối SD WebUI Forge...';
  try {
    const res = await api(`/api/forge/ping?url=${encodeURIComponent(url)}`);
    if (res.reachable) {
      const ad = res.hasAdetailer ? 'ADetailer: ✅' : 'ADetailer: ❌';
      const ip = res.hasIpAdapterFace ? 'IP-Adapter Face: ✅' : 'IP-Adapter Face: ❌';
      const up = res.bestUpscaler ? ` · Hires: ${res.bestUpscaler}` : '';
      const ckpt = res.currentCheckpoint ? ` · Model: ${res.currentCheckpoint}` : '';
      $('#forgeStatus').textContent = `✅ Forge OK! ${ad} · ${ip}${up}${ckpt}`;
      const dl = $('#forgeCheckpointList');
      if (dl && Array.isArray(res.checkpoints) && res.checkpoints.length > 0) {
        dl.innerHTML = res.checkpoints.map((c) => `<option value="${escapeHtml(c)}"></option>`).join('');
      }
    } else {
      $('#forgeStatus').textContent = `❌ Chưa kết nối được (${res.error || res.status}). Hãy chạy D:\\Forge\\Start-Forge-Drama.bat trước!`;
    }
  } catch (err) {
    $('#forgeStatus').textContent = `❌ ${err.message}`;
  }
}

async function testForgeRender() {
  const btn = $('#testForgeRenderBtn');
  const wrap = $('#forgeTestPreviewWrap');
  const img = $('#forgeTestImg');
  const meta = $('#forgeTestMeta');
  if (btn) btn.disabled = true;
  $('#forgeStatus').textContent = '🧪 Forge đang vẽ thử 1 ảnh kiểm tra nét mặt & 5 ngón tay (chờ ~10-25s)...';
  try {
    const res = await api('/api/forge/test-render', {
      method: 'POST',
      body: JSON.stringify({
        forgeUrl: $('#sForgeUrl').value.trim(),
        forgeCheckpoint: $('#sForgeCheckpoint').value.trim(),
        forgeUseDmd2: $('#sForgeUseDmd2').checked,
        forgeEnablePag: $('#sForgeEnablePag').checked,
        forgeEnableAdetailer: $('#sForgeEnableAdetailer').checked,
        forgeEnableHandFix: $('#sForgeEnableHandFix').checked,
        forgeEnableIpAdapter: $('#sForgeEnableIpAdapter').checked,
        forgeHiresCloseup: $('#sForgeHiresCloseup').checked,
        forgeAutoStyleFromIdea: false,
        stylePreset: $('#sStylePreset').value,
        imageStyle: $('#sImageStyle').value.trim()
      })
    });
    if (res.ok && res.imageDataUrl) {
      img.src = res.imageDataUrl;
      const sec = (res.elapsedMs / 1000).toFixed(1);
      meta.textContent = `${res.profileLabel} · ${sec}s · ${res.steps} steps / CFG ${res.cfg} · Hires: ${res.upscaler} · Sửa tay 5 ngón: ${res.hasHandFix ? 'Có' : 'Tắt'}`;
      wrap.classList.remove('hidden');
      $('#forgeStatus').textContent = `✅ Vẽ thử xong trong ${sec}s! Kiểm tra ảnh mẫu ngay bên dưới.`;
    }
  } catch (err) {
    $('#forgeStatus').textContent = `❌ Vẽ thử lỗi: ${err.message}`;
  } finally {
    if (btn) btn.disabled = false;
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
  $('#importStoryJsonBtn')?.addEventListener('click', openStoryJsonPicker);
  $('#closeStoryImportBtn')?.addEventListener('click', () => $('#storyImportModal')?.classList.add('hidden'));
  $('#openMergeEpisodesBtn')?.addEventListener('click', openMergeEpisodesModal);
  $('#closeMergeEpisodesBtn')?.addEventListener('click', () => $('#mergeEpisodesModal')?.classList.add('hidden'));
  $('#cancelMergeEpisodesBtn')?.addEventListener('click', () => $('#mergeEpisodesModal')?.classList.add('hidden'));
  $('#confirmMergeEpisodesBtn')?.addEventListener('click', confirmMergeEpisodes);
  $('#closeCastLibraryBtn')?.addEventListener('click', () => $('#castLibraryModal')?.classList.add('hidden'));
  $('#castUploadNewBtn')?.addEventListener('click', uploadNewCastLibraryFace);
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
  $('#addShotBtn')?.addEventListener('click', () => addShotAfter(null));
  $('#importPackBtn').addEventListener('click', importClipsZip);
  $('#reassembleBtn').addEventListener('click', reassembleVideo);
  $('#cleanupProjectBtn')?.addEventListener('click', cleanupActiveProject);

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
  $('#pingForgeBtn')?.addEventListener('click', pingForge);
  $('#testForgeRenderBtn')?.addEventListener('click', testForgeRender);
  $('#closeForgeTestBtn')?.addEventListener('click', () => $('#forgeTestPreviewWrap')?.classList.add('hidden'));
  $('#sForgeIpWeight')?.addEventListener('input', (e) => {
    $('#forgeIpWeightVal').textContent = e.target.value;
  });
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
      visualPreset: ['donghua', 'kdrama', 'anime'].includes(s.stylePreset) ? s.stylePreset : 'donghua',
      duration: s.defaultDuration !== undefined && s.defaultDuration !== null ? Number(s.defaultDuration) : 20,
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
  const urlProj = new URLSearchParams(window.location.search).get('project');
  loadProjects().then(() => {
    if (urlProj) selectProject(urlProj);
  });
}

init();
