import fs from 'node:fs';
import path from 'node:path';
import { getProject, saveProject, getProjectDir, getSettings, resolveVisualProfile } from './store.js';
import { generateStoryboard } from './adapters/llm.js';
import { generateCharacterPortrait, generateShotMedia } from './adapters/media.js';
import { getStylePalette } from './adapters/mock.js';
import { synthesizeShotVoice, getAudioDuration } from './adapters/tts.js';
import { animateShotWithWorker } from './adapters/lipsync.js';
import { assembleFinalVideo, renderClipFromImage, normalizeVideoClip } from './media/ffmpeg.js';

const activeJobs = new Set();

function getShotCharacters(shot, characters) {
  return (shot.characterIds || [])
    .map((id) => (characters || []).find((c) => c.id === id))
    .filter(Boolean);
}

function withLooks(shot, characters) {
  const shotChars = getShotCharacters(shot, characters);
  const looks = shotChars.map((c) => `${c.name}: ${c.appearance}${c.outfit ? `, wearing ${c.outfit}` : ''}`);
  const outfits = shotChars.map((c) => (c.outfit ? `${c.name} wearing ${c.outfit}` : '')).filter(Boolean);
  return { ...shot, characterLooks: looks, characterOutfits: outfits };
}

function getShotRefPaths(shot, characters) {
  return getShotCharacters(shot, characters)
    .map((c) => c.avatarPath)
    .filter(Boolean);
}

export function isProjectRunning(id) {
  return activeJobs.has(id);
}

function updateProject(id, patch) {
  const current = getProject(id);
  if (!current) return null;
  return saveProject({ ...current, ...patch });
}

function fileExistsInDir(dir, relName) {
  return Boolean(relName && fs.existsSync(path.join(dir, relName)));
}

function formatColabStage(stage) {
  const map = {
    queued: 'Đang xếp hàng GPU',
    i2v: 'Wan2.1 I2V (tạo chuyển động)',
    lipsync: 'Lip-Sync (nhép miệng)',
    'lipsync-crop': 'Lip-Sync tách mặt người nói',
    done: 'Đang tải clip về máy'
  };
  return map[String(stage || '').toLowerCase()] || String(stage || 'Đang xử lý GPU');
}

function runProjectPipeline(projectId, { resume = false } = {}) {
  if (activeJobs.has(projectId)) {
    const err = new Error('Phim này đang được xử lý, vui lòng chờ hoàn tất.');
    err.statusCode = 409;
    throw err;
  }
  activeJobs.add(projectId);

  (async () => {
    let pendingMotionTask = null;
    let pipelineAborted = false;
    const flushPendingMotion = async () => {
      if (!pendingMotionTask) return;
      const task = pendingMotionTask;
      pendingMotionTask = null;
      await task;
    };
    try {
      const settings = getSettings();
      let project = getProject(projectId);
      if (!project) return;
      const mode = project.mode || settings.mode || 'mock';
      const styleLabel = getStylePalette(project.style).label;
      const projectDir = getProjectDir(projectId);
      const baseSeed = Number.isInteger(project.baseSeed) && project.baseSeed > 0
        ? project.baseSeed
        : (100000000 + Math.floor(Math.random() * 1900000000));
      const visualProfile = resolveVisualProfile({
        idea: `${project.idea || ''} ${project.logline || ''}`,
        style: project.style || 'drama',
        visualPreset: project.visualPreset || project.visualProfilePreset || '',
        settings
      });
      if (project.baseSeed !== baseSeed || project.visualProfileLabel !== visualProfile.label) {
        project = updateProject(projectId, {
          baseSeed,
          visualProfilePreset: visualProfile.preset,
          visualProfileLabel: visualProfile.label
        }) || project;
      }

      // Step 1: Script & Storyboard (bỏ qua nếu resume và đã có kịch bản)
      const hasStoryboard = resume && Array.isArray(project.characters) && project.characters.length > 0 && Array.isArray(project.shots) && project.shots.length > 0;
      if (!hasStoryboard) {
        updateProject(projectId, {
          status: 'running',
          error: null,
          progress: {
            step: 1,
            label: 'Viết kịch bản theo ý tưởng của bạn...',
            detail: mode === 'mock' ? 'Đang dựng kịch bản mẫu miễn phí' : 'Đang gọi AI lên kịch bản & chia cảnh',
            percent: 12
          }
        });

        const sb = await generateStoryboard({
          idea: project.idea,
          style: project.style,
          duration: project.duration,
          dialogueLang: project.dialogueLang,
          mode,
          settings,
          visualPreset: visualProfile.preset,
          lockedCharacters: project.lockedCharacters || [],
          previousLogline: project.previousLogline || ''
        });
        if (!getProject(projectId)) return;

        project = updateProject(projectId, {
          title: sb.title,
          logline: sb.logline,
          sceneSetting: sb.sceneSetting || '',
          characters: sb.characters,
          shots: sb.shots,
          progress: {
            step: 2,
            label: 'Sắp xếp nhân vật và cảnh quay...',
            detail: `Đã tạo ${sb.characters.length} nhân vật & ${sb.shots.length} cảnh quay`,
            percent: 28
          }
        });

        // Chế độ 2 bước: dừng lại cho người dùng duyệt/sửa kịch bản, thoại, vị trí người nói trước khi vẽ ảnh & chạy GPU
        if (settings.reviewScriptFirst && mode !== 'mock') {
          updateProject(projectId, {
            status: 'review_script',
            error: null,
            progress: {
              step: 1,
              label: 'Chờ duyệt kịch bản & diễn xuất',
              detail: 'Xem hoặc sửa lời thoại, cảm xúc & vị trí người nói → bấm "Duyệt xong → Vẽ & Dựng phim"',
              percent: 28
            }
          });
          return;
        }
      } else {
        project = updateProject(projectId, {
          status: 'running',
          error: null,
          progress: {
            step: 2,
            label: 'Tiếp tục từ chỗ dừng...',
            detail: 'Giữ nguyên kịch bản & các ảnh đã tạo sẵn',
            percent: 25
          }
        });
      }

      // Step 2: Characters (lưu ngay từng nhân vật chính xong, bỏ qua NPC phụ isMain=false hoặc ảnh đã có sẵn)
      const updatedChars = [...(project.characters || [])];
      for (let i = 0; i < updatedChars.length; i++) {
        if (!getProject(projectId)) return;
        const ch = updatedChars[i];
        if (ch.isMain === false) continue;
        const expectedAvatar = `char_${ch.id}.png`;
        if (fileExistsInDir(projectDir, ch.avatarPath || expectedAvatar)) {
          updatedChars[i] = { ...ch, avatarPath: ch.avatarPath || expectedAvatar };
          continue;
        }
        updateProject(projectId, {
          progress: {
            step: 2,
            label: 'Tạo ảnh nhân vật...',
            detail: `Nhân vật ${i + 1}/${updatedChars.length}: ${ch.name}`,
            percent: 24 + Math.round((i / Math.max(1, updatedChars.length)) * 10)
          }
        });
        const avatarPath = await generateCharacterPortrait({
          character: ch,
          characterIndex: i,
          projectDir,
          mode,
          settings,
          visualProfile,
          baseSeed
        });
        updatedChars[i] = { ...ch, avatarPath };
        project = updateProject(projectId, { characters: updatedChars });
        if (!project) return;
      }

      const updatedShots = [...(project.shots || [])];
      const canOverlapMotion = Boolean(
        mode === 'api' &&
        settings.imageProvider !== 'fal' &&
        settings.motionServerUrl &&
        String(settings.motionServerUrl).trim() &&
        !settings.reviewBeforeMotion
      );

      for (let i = 0; i < updatedShots.length; i++) {
        if (!getProject(projectId)) return;
        const takeTag = `t${updatedShots[i].takeNumber || 1}`;
        const defaultVoice = `voice_${i}_${takeTag}.mp3`;
        const defaultImg = `shot_${i}_${takeTag}.png`;
        const defaultClip = `clip_${i}_${takeTag}.mp4`;

        let shot = { ...updatedShots[i] };
        const hasVoice = fileExistsInDir(projectDir, shot.voicePath || defaultVoice);
        const hasImg = fileExistsInDir(projectDir, shot.imagePath || defaultImg);
        const hasClip = fileExistsInDir(projectDir, shot.clipPath || defaultClip);

        // Nếu resume và cảnh này đã đủ cả ảnh + clip + voice thì bỏ qua luôn (0 tốn token!)
        if (resume && hasImg && hasClip && (settings.ttsEnabled === false || hasVoice)) {
          updatedShots[i] = {
            ...shot,
            imagePath: shot.imagePath || defaultImg,
            clipPath: shot.clipPath || defaultClip,
            voicePath: hasVoice ? (shot.voicePath || defaultVoice) : shot.voicePath,
            status: 'done'
          };
          updateProject(projectId, { shots: updatedShots });
          continue;
        }

        shot.status = 'rendering';
        updatedShots[i] = shot;
        const pct = 34 + Math.round((i / updatedShots.length) * 46);
        updateProject(projectId, {
          shots: updatedShots,
          progress: {
            step: 2,
            label: resume ? 'Tiếp tục các cảnh còn thiếu...' : 'Sắp xếp nhân vật và cảnh quay...',
            detail: canOverlapMotion
              ? `Đang chuẩn bị Cảnh ${i + 1}/${updatedShots.length} (song song Colab render cảnh trước)`
              : `Đang tạo cảnh ${i + 1}/${updatedShots.length} (${shot.cameraType})`,
            percent: pct
          }
        });

        // 1. Lồng tiếng TTS (bỏ qua nếu là cảnh không thoại isSilent hoặc file voice đã có sẵn)
        const hasSpeechText = !shot.isSilent && Boolean(String(shot.dialogueText || shot.subtitleText || '').replace(/^\.+$/, '').trim());
        if (settings.ttsEnabled !== false && hasSpeechText) {
          if (resume && hasVoice) {
            const voiceFile = shot.voicePath || defaultVoice;
            const dur = shot.voiceDuration || await getAudioDuration(path.join(projectDir, voiceFile));
            const targetDur = dur > 0 ? Math.max(2.0, Math.min(10, Number((dur + 0.25).toFixed(1)))) : shot.durationSec;
            shot = { ...shot, voicePath: voiceFile, voiceDuration: dur || shot.voiceDuration, durationSec: targetDur };
          } else {
            const speaker = getShotCharacters(shot, updatedChars)[0] || updatedChars[i % Math.max(1, updatedChars.length)];
            const tts = await synthesizeShotVoice({
              text: shot.dialogueText || shot.subtitleText,
              voiceRole: speaker?.voiceRole || (speaker?.gender === 'female' ? 'lead_female' : 'lead_male'),
              emotion: shot.emotion || 'calm',
              lang: project.dialogueLang || 'vi',
              outputName: defaultVoice,
              projectDir,
              motionServerUrl: settings.motionServerUrl || ''
            });
            if (tts) {
              const targetDur = Math.max(2.0, Math.min(10, Number((tts.durationSec + 0.25).toFixed(1))));
              shot = {
                ...shot,
                voicePath: tts.audioPath,
                voiceDuration: tts.durationSec,
                voiceProvider: tts.provider,
                durationSec: targetDur
              };
            }
          }
          updatedShots[i] = shot;
          updateProject(projectId, { shots: updatedShots });
        }

        // 2. Tạo ảnh (chỉ gọi AI khi ảnh chưa tồn tại!) + render clip (có Pipeline Overlap với Colab GPU)
        let imgPath = shot.imagePath || defaultImg;
        let clipPath = shot.clipPath || defaultClip;
        let media = null;
        if (resume && hasImg) {
          if (!hasClip) {
            await renderClipFromImage({
              imageName: imgPath,
              outputName: clipPath,
              projectDir,
              durationSec: shot.durationSec,
              motionEffect: shot.motionEffect
            });
          }
        } else {
          const prevShot = i > 0 ? updatedShots[i - 1] : null;
          const prevImagePath = prevShot?.imagePath || null;
          media = await generateShotMedia({
            shot: withLooks(shot, updatedChars),
            prevShot,
            prevImagePath,
            shotIndex: i,
            totalShots: updatedShots.length,
            style: project.style || 'drama',
            styleLabel,
            projectDir,
            mode,
            settings,
            visualProfile,
            referencePaths: getShotRefPaths(shot, updatedChars),
            baseSeed,
            deferWorkerMotion: canOverlapMotion
          });
          imgPath = media.imagePath;
          clipPath = media.clipPath;
        }

        if (media?.deferred) {
          // Lưu ngay ảnh vừa vẽ xong lên UI, chờ Colab render xong cảnh trước (nếu có) rồi đẩy cảnh này chạy nền song song!
          updatedShots[i] = { ...shot, imagePath: imgPath, clipPath, status: 'rendering' };
          updateProject(projectId, { shots: updatedShots });
          await flushPendingMotion();

          const capturedIdx = i;
          const capturedShot = { ...shot, imagePath: imgPath, clipPath };
          const capturedImgFull = path.join(projectDir, imgPath);
          const capturedVoiceFull = capturedShot.voicePath ? path.join(projectDir, capturedShot.voicePath) : null;
          const capturedRawName = media.rawVideoName || `shot_${capturedIdx}_${takeTag}_raw.mp4`;
          const capturedRawFull = path.join(projectDir, capturedRawName);
          const prevDoneShot = capturedIdx > 0 ? updatedShots[capturedIdx - 1] : null;
          const capturedRefFrame = prevDoneShot?.clipPath && fileExistsInDir(projectDir, prevDoneShot.clipPath)
            ? path.join(projectDir, prevDoneShot.clipPath)
            : (prevDoneShot?.imagePath && fileExistsInDir(projectDir, prevDoneShot.imagePath)
              ? path.join(projectDir, prevDoneShot.imagePath)
              : null);

          pendingMotionTask = (async () => {
            let motionApplied = false;
            let motionModeUsed = null;
            let motionError = null;
            try {
              const animRes = await animateShotWithWorker({
                serverUrl: settings.motionServerUrl,
                motionMode: settings.motionMode || 'auto',
                motionQuality: settings.motionQuality || 'balanced',
                style: project.style || 'drama',
                visualPreset: visualProfile?.preset || project.visualProfilePreset || settings.stylePreset || '',
                prevEmotion: prevDoneShot?.emotion || '',
                sameSpeaker: Boolean(prevDoneShot?.speakerName && capturedShot?.speakerName && prevDoneShot.speakerName === capturedShot.speakerName),
                shot: capturedShot,
                imagePath: capturedImgFull,
                refFramePath: capturedRefFrame,
                voicePath: capturedVoiceFull,
                outputPath: capturedRawFull,
                onProgress: ({ stage, elapsedSec }) => {
                  if (pipelineAborted) return;
                  updateProject(projectId, {
                    progress: {
                      step: 2,
                      label: `Colab GPU · Cảnh ${capturedIdx + 1}/${updatedShots.length}: ${formatColabStage(stage)}`,
                      detail: `Đã chạy ${Math.round(elapsedSec)}s (tự cập nhật thời gian thực)`,
                      percent: Math.min(84, 34 + Math.round(((capturedIdx + 0.5) / updatedShots.length) * 46))
                    }
                  });
                }
              });
              await normalizeVideoClip({
                inputName: capturedRawName,
                outputName: clipPath,
                projectDir,
                durationSec: capturedShot.durationSec,
                impactFlash: (project.style || 'drama') === 'action' || capturedShot.sfx === 'hit'
              });
              try { if (fs.existsSync(capturedRawFull)) fs.unlinkSync(capturedRawFull); } catch { /* ignore */ }
              motionApplied = true;
              motionModeUsed = animRes?.modeUsed || 'both';
            } catch (err) {
              motionError = err.message || 'Lỗi không xác định từ Motion Worker.';
              console.warn(`[pipeline] Overlap Motion Worker lỗi ở cảnh ${capturedIdx + 1}, chuyển sang Ken Burns:`, motionError);
              try { if (fs.existsSync(capturedRawFull)) fs.unlinkSync(capturedRawFull); } catch { /* ignore */ }
              await renderClipFromImage({
                imageName: imgPath,
                outputName: clipPath,
                projectDir,
                durationSec: capturedShot.durationSec,
                motionEffect: capturedShot.motionEffect
              });
            }
            updatedShots[capturedIdx] = {
              ...updatedShots[capturedIdx],
              imagePath: imgPath,
              clipPath,
              motionApplied,
              motionModeUsed,
              motionError,
              status: 'done'
            };
            if (!pipelineAborted) {
              updateProject(projectId, { shots: updatedShots });
            }
          })();
        } else {
          updatedShots[i] = {
            ...shot,
            imagePath: imgPath,
            clipPath,
            motionApplied: media ? Boolean(media.motionApplied) : Boolean(shot.motionApplied),
            motionModeUsed: media ? (media.motionModeUsed || null) : (shot.motionModeUsed || null),
            motionError: media ? (media.motionError || null) : (shot.motionError || null),
            status: 'done'
          };
          updateProject(projectId, { shots: updatedShots });
        }
      }
      // Chờ cảnh cuối cùng hoàn tất render trên Colab GPU trước khi ghép phim
      await flushPendingMotion();

      // Step 3: Assemble final MP4
      if (!getProject(projectId)) return;
      project = updateProject(projectId, {
        progress: {
          step: 3,
          label: 'Dựng và xuất phim...',
          detail: 'FFmpeg đang ghép clip, xfade, giọng nói, nhạc nền & phụ đề động...',
          percent: 88
        }
      });

      const out = await assembleFinalVideo({
        project,
        projectDir,
        subtitleBurnIn: settings.subtitleBurnIn,
        bgmVolume: settings.bgmVolume,
        sfxEnabled: settings.sfxEnabled,
        xfadeEnabled: settings.xfadeEnabled !== false
      });

      const failedMotionShots = (project.shots || [])
        .map((s, idx) => (s.motionError ? `Cảnh ${idx + 1}: ${s.motionError}` : null))
        .filter(Boolean);
      updateProject(projectId, {
        status: 'completed',
        error: failedMotionShots.length ? `Video đã xuất nhưng một số cảnh fallback Ken Burns: ${failedMotionShots.join(' | ')}` : null,
        outputVideo: out.outputVideo,
        outputSrt: out.outputSrt,
        actualDuration: out.totalDuration,
        progress: {
          step: 3,
          label: failedMotionShots.length ? 'Hoàn tất (có cảnh ảnh tĩnh fallback)' : 'Hoàn tất xuất phim!',
          detail: `Video 1080×1920 (${out.totalDuration}s) đã sẵn sàng`,
          percent: 100
        }
      });
    } catch (err) {
      pipelineAborted = true;
      await flushPendingMotion().catch(() => {});
      updateProject(projectId, {
        status: 'error',
        error: err.message || 'Có lỗi xảy ra khi tạo video.',
        progress: {
          step: 0,
          label: 'Tạm dừng vì gặp lỗi',
          detail: err.message || 'Lỗi không xác định',
          percent: 0
        }
      });
    } finally {
      pipelineAborted = true;
      activeJobs.delete(projectId);
    }
  })();
}

export function startAutoPilot(projectId) {
  return runProjectPipeline(projectId, { resume: false });
}

export function startResumeProject(projectId) {
  return runProjectPipeline(projectId, { resume: true });
}

export function startRerollShot(projectId, shotId) {
  if (activeJobs.has(projectId)) {
    const err = new Error('Phim này đang được xử lý, vui lòng chờ hoàn tất.');
    err.statusCode = 409;
    throw err;
  }
  activeJobs.add(projectId);

  (async () => {
    let pendingMotionTask = null;
    let pipelineAborted = false;
    const flushPendingMotion = async () => {
      if (!pendingMotionTask) return;
      const task = pendingMotionTask;
      pendingMotionTask = null;
      await task;
    };
    try {
      const settings = getSettings();
      let project = getProject(projectId);
      if (!project) return;
      const mode = project.mode || settings.mode || 'mock';
      const styleLabel = getStylePalette(project.style).label;
      const projectDir = getProjectDir(projectId);
      const baseSeed = Number.isInteger(project.baseSeed) && project.baseSeed > 0
        ? project.baseSeed
        : (100000000 + Math.floor(Math.random() * 1900000000));
      const visualProfile = resolveVisualProfile({
        idea: `${project.idea || ''} ${project.logline || ''}`,
        style: project.style || 'drama',
        visualPreset: project.visualPreset || project.visualProfilePreset || '',
        settings
      });
      if (project.baseSeed !== baseSeed || project.visualProfileLabel !== visualProfile.label) {
        project = updateProject(projectId, {
          baseSeed,
          visualProfilePreset: visualProfile.preset,
          visualProfileLabel: visualProfile.label
        }) || project;
      }
      const idx = project.shots.findIndex((s) => s.id === shotId);
      if (idx === -1) throw new Error('Không tìm thấy cảnh quay.');

      const shots = [...project.shots];
      const nextTake = (shots[idx].takeNumber || 1) + 1;
      shots[idx] = { ...shots[idx], takeNumber: nextTake, status: 'rendering' };

      updateProject(projectId, {
        status: 'running',
        error: null,
        shots,
        progress: {
          step: 2,
          label: `Đang tạo lại cảnh ${idx + 1}...`,
          detail: `Take #${nextTake} (${shots[idx].cameraType})`,
          percent: 45
        }
      });

      const prevShot = idx > 0 ? shots[idx - 1] : null;
      const prevImagePath = prevShot?.imagePath || null;
      const media = await generateShotMedia({
        shot: withLooks(shots[idx], project.characters),
        prevShot,
        prevImagePath,
        shotIndex: idx,
        totalShots: shots.length,
        style: project.style || 'drama',
        styleLabel,
        projectDir,
        mode,
        settings,
        visualProfile,
        referencePaths: getShotRefPaths(shots[idx], project.characters),
        baseSeed: Number.isInteger(project.baseSeed) ? project.baseSeed : null
      });

      const latest = getProject(projectId);
      if (!latest) return;
      const mergedShots = [...latest.shots];
      const latestIdx = mergedShots.findIndex((s) => s.id === shotId);
      if (latestIdx === -1) throw new Error('Không tìm thấy cảnh quay.');
      mergedShots[latestIdx] = {
        ...mergedShots[latestIdx],
        imagePath: media.imagePath,
        clipPath: media.clipPath,
        motionApplied: Boolean(media.motionApplied),
        motionModeUsed: media.motionModeUsed || null,
        motionError: media.motionError || null,
        status: 'done',
        needsRerender: false
      };

      project = updateProject(projectId, {
        shots: mergedShots,
        progress: {
          step: 3,
          label: 'Đang ghép lại video hoàn chỉnh...',
          detail: 'FFmpeg cập nhật cảnh mới & phụ đề',
          percent: 85
        }
      });

      const out = await assembleFinalVideo({
        project,
        projectDir,
        subtitleBurnIn: settings.subtitleBurnIn,
        bgmVolume: settings.bgmVolume,
        sfxEnabled: settings.sfxEnabled,
        xfadeEnabled: settings.xfadeEnabled !== false
      });

      updateProject(projectId, {
        status: 'completed',
        outputVideo: out.outputVideo,
        outputSrt: out.outputSrt,
        actualDuration: out.totalDuration,
        progress: {
          step: 3,
          label: 'Đã cập nhật cảnh mới!',
          detail: `Video 1080×1920 (${out.totalDuration}s) đã sẵn sàng`,
          percent: 100
        }
      });
    } catch (err) {
      updateProject(projectId, {
        status: 'error',
        error: err.message || 'Lỗi khi tạo lại cảnh.',
        progress: {
          step: 0,
          label: 'Lỗi tạo lại cảnh',
          detail: err.message || 'Lỗi không xác định',
          percent: 0
        }
      });
    } finally {
      activeJobs.delete(projectId);
    }
  })();
}

export function startReassemble(projectId) {
  if (activeJobs.has(projectId)) {
    const err = new Error('Phim này đang được xử lý, vui lòng chờ hoàn tất.');
    err.statusCode = 409;
    throw err;
  }
  activeJobs.add(projectId);

  (async () => {
    let pendingMotionTask = null;
    let pipelineAborted = false;
    const flushPendingMotion = async () => {
      if (!pendingMotionTask) return;
      const task = pendingMotionTask;
      pendingMotionTask = null;
      await task;
    };
    try {
      const settings = getSettings();
      let project = getProject(projectId);
      if (!project) return;
      const projectDir = getProjectDir(projectId);

      // 1. Tạo lại giọng nói TTS cho những cảnh đã sửa lời thoại/phụ đề
      const shots = [...(project.shots || [])];
      let shotsChanged = false;
      if (settings.ttsEnabled !== false) {
        for (let i = 0; i < shots.length; i++) {
          const s = shots[i];
          if (!s.needsVoiceRerender) continue;
          if (!getProject(projectId)) return;
          updateProject(projectId, {
            status: 'running',
            error: null,
            progress: {
              step: 2,
              label: `Đang lồng tiếng lại cảnh ${i + 1}...`,
              detail: s.subtitleText || s.dialogueText || '',
              percent: 18
            }
          });
          const speaker = getShotCharacters(s, project.characters)[0] || (project.characters || [])[i % Math.max(1, (project.characters || []).length)];
          const tts = await synthesizeShotVoice({
            text: s.dialogueText || s.subtitleText,
            voiceRole: speaker?.voiceRole || (speaker?.gender === 'female' ? 'lead_female' : 'lead_male'),
            emotion: s.emotion || 'calm',
            lang: project.dialogueLang || 'vi',
            outputName: `voice_${i}_t${(s.takeNumber || 1)}_e${Date.now() % 10000}.mp3`,
            projectDir,
            motionServerUrl: settings.motionServerUrl || ''
          });
          if (tts) {
            const minDur = Math.max(2.0, Math.min(10, Number((tts.durationSec + 0.25).toFixed(1))));
            const nextDur = Math.max(Number(s.durationSec) || 0, minDur);
            shots[i] = {
              ...s,
              voicePath: tts.audioPath,
              voiceDuration: tts.durationSec,
              voiceProvider: tts.provider,
              durationSec: nextDur,
              needsRerender: Boolean(s.needsRerender || nextDur !== s.durationSec),
              needsVoiceRerender: false
            };
          } else {
            shots[i] = { ...s, needsVoiceRerender: false };
          }
          shotsChanged = true;
        }
      }

      // 2. Render lại những cảnh đã đổi motionEffect hoặc durationSec (nếu có ảnh gốc)
      const toRerender = shots
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.needsRerender && s.imagePath && fs.existsSync(path.join(projectDir, s.imagePath)));

      if (toRerender.length > 0) {
        for (let k = 0; k < toRerender.length; k++) {
          if (!getProject(projectId)) return;
          const { s, i } = toRerender[k];
          const pct = 25 + Math.round((k / toRerender.length) * 45);
          updateProject(projectId, {
            status: 'running',
            error: null,
            progress: {
              step: 2,
              label: `Đang cập nhật hiệu ứng cảnh ${i + 1}...`,
              detail: `${s.motionEffect} · ${s.durationSec}s`,
              percent: pct
            }
          });
          const clipName = s.clipPath || `clip_${i}_t${s.takeNumber || 1}.mp4`;
          await renderClipFromImage({
            imageName: s.imagePath,
            outputName: clipName,
            projectDir,
            durationSec: s.durationSec,
            motionEffect: s.motionEffect
          });
          shots[i] = { ...s, clipPath: clipName, needsRerender: false };
          shotsChanged = true;
        }
      }

      if (shotsChanged) {
        project = updateProject(projectId, { shots });
        if (!project) return;
      }

      updateProject(projectId, {
        status: 'running',
        error: null,
        progress: {
          step: 3,
          label: 'Đang ghép lại phim & phụ đề...',
          detail: 'FFmpeg xử lý bản xuất mới',
          percent: 75
        }
      });

      const out = await assembleFinalVideo({
        project,
        projectDir,
        subtitleBurnIn: settings.subtitleBurnIn,
        bgmVolume: settings.bgmVolume,
        sfxEnabled: settings.sfxEnabled,
        xfadeEnabled: settings.xfadeEnabled !== false
      });

      updateProject(projectId, {
        status: 'completed',
        outputVideo: out.outputVideo,
        outputSrt: out.outputSrt,
        actualDuration: out.totalDuration,
        progress: {
          step: 3,
          label: 'Đã xuất lại video!',
          detail: `Video 1080×1920 (${out.totalDuration}s) đã sẵn sàng`,
          percent: 100
        }
      });
    } catch (err) {
      updateProject(projectId, {
        status: 'error',
        error: err.message || 'Lỗi khi ghép lại video.',
        progress: {
          step: 0,
          label: 'Lỗi xuất video',
          detail: err.message || 'Lỗi không xác định',
          percent: 0
        }
      });
    } finally {
      activeJobs.delete(projectId);
    }
  })();
}

export function startAnimateExistingProject(projectId) {
  if (activeJobs.has(projectId)) {
    const err = new Error('Phim này đang được xử lý, vui lòng chờ hoàn tất.');
    err.statusCode = 409;
    throw err;
  }
  activeJobs.add(projectId);

  (async () => {
    let pendingMotionTask = null;
    let pipelineAborted = false;
    const flushPendingMotion = async () => {
      if (!pendingMotionTask) return;
      const task = pendingMotionTask;
      pendingMotionTask = null;
      await task;
    };
    try {
      const settings = getSettings();
      let project = getProject(projectId);
      if (!project) return;
      const serverUrl = String(settings.motionServerUrl || '').trim();
      if (!serverUrl) {
        throw new Error('Chưa nhập Motion & Lip-Sync Worker URL trong mục Cài đặt API.');
      }
      const projectDir = getProjectDir(projectId);
      const shots = [...(project.shots || [])];
      let successCount = 0;
      const failedNotes = [];

      for (let i = 0; i < shots.length; i++) {
        if (!getProject(projectId)) return;
        const shot = shots[i];
        const imgPath = shot.imagePath ? path.join(projectDir, shot.imagePath) : null;
        if (!imgPath || !fs.existsSync(imgPath)) continue;
        // Giữ nguyên các cảnh đã animate thành công trước đó (tránh tốn GPU render lại)
        if (shot.motionApplied && shot.clipPath && fs.existsSync(path.join(projectDir, shot.clipPath))) {
          successCount++;
          continue;
        }

        const pct = 10 + Math.round((i / Math.max(1, shots.length)) * 70);
        updateProject(projectId, {
          status: 'running',
          error: null,
          progress: {
            step: 2,
            label: `Đang tạo chuyển động & nhép miệng (Colab GPU)...`,
            detail: `Cảnh ${i + 1}/${shots.length} (${shot.cameraType}) — giữ nguyên ảnh gốc`,
            percent: pct
          }
        });

        const tag = `anim_${Date.now() % 100000}`;
        const rawName = `shot_${i}_${tag}_raw.mp4`;
        const clipName = `clip_${i}_${tag}.mp4`;
        const rawPath = path.join(projectDir, rawName);
        const voicePath = shot.voicePath ? path.join(projectDir, shot.voicePath) : null;

        const prevForBridge = i > 0 ? shots[i - 1] : null;
        const refBridgePath = prevForBridge?.clipPath && fs.existsSync(path.join(projectDir, prevForBridge.clipPath))
          ? path.join(projectDir, prevForBridge.clipPath)
          : (prevForBridge?.imagePath && fs.existsSync(path.join(projectDir, prevForBridge.imagePath))
            ? path.join(projectDir, prevForBridge.imagePath)
            : null);

        try {
          const res = await animateShotWithWorker({
            serverUrl,
            motionMode: settings.motionMode || 'auto',
            motionQuality: settings.motionQuality || 'balanced',
            style: project.style || 'drama',
            visualPreset: project.visualProfilePreset || settings.stylePreset || '',
            prevEmotion: prevForBridge?.emotion || '',
            sameSpeaker: Boolean(prevForBridge?.speakerName && shot?.speakerName && prevForBridge.speakerName === shot.speakerName),
            shot,
            imagePath: imgPath,
            refFramePath: refBridgePath,
            voicePath,
            outputPath: rawPath,
            onProgress: ({ stage, elapsedSec }) => {
              updateProject(projectId, {
                progress: {
                  step: 2,
                  label: `Colab GPU · Cảnh ${i + 1}/${shots.length}: ${formatColabStage(stage)}`,
                  detail: `Đã chạy ${Math.round(elapsedSec)}s · giữ nguyên ảnh gốc`,
                  percent: Math.min(82, 10 + Math.round(((i + 0.5) / Math.max(1, shots.length)) * 70))
                }
              });
            }
          });
          await normalizeVideoClip({
            inputName: rawName,
            outputName: clipName,
            projectDir,
            durationSec: shot.durationSec || 4,
            impactFlash: project.style === 'action' || shot.sfx === 'hit'
          });
          try { fs.unlinkSync(rawPath); } catch { /* ignore */ }
          shots[i] = { ...shot, clipPath: clipName, motionApplied: true, motionModeUsed: res?.modeUsed || 'both', motionError: null, needsRerender: false, status: 'done' };
          successCount++;
          project = updateProject(projectId, { shots });
        } catch (err) {
          console.warn(`[pipeline] Tạo chuyển động cảnh ${i + 1} lỗi:`, err.message);
          failedNotes.push(`Cảnh ${i + 1}: ${err.message}`);
          shots[i] = { ...shot, motionError: err.message || 'Lỗi từ Motion Worker' };
          project = updateProject(projectId, { shots });
          try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch { /* ignore */ }
        }
      }

      if (successCount === 0) {
        throw new Error(`Không tạo được chuyển động cảnh nào từ Worker. ${failedNotes[0] || ''}`);
      }

      project = updateProject(projectId, {
        progress: {
          step: 3,
          label: 'Đang ghép phim có chuyển động...',
          detail: `Đã animate ${successCount}/${shots.length} cảnh — FFmpeg xuất video...`,
          percent: 88
        }
      });

      const out = await assembleFinalVideo({
        project,
        projectDir,
        subtitleBurnIn: settings.subtitleBurnIn,
        bgmVolume: settings.bgmVolume,
        sfxEnabled: settings.sfxEnabled,
        xfadeEnabled: settings.xfadeEnabled !== false
      });

      updateProject(projectId, {
        status: 'completed',
        error: failedNotes.length ? `Hoàn tất ${successCount}/${shots.length} cảnh (lỗi: ${failedNotes.join(' | ')})` : null,
        outputVideo: out.outputVideo,
        outputSrt: out.outputSrt,
        actualDuration: out.totalDuration,
        progress: {
          step: 3,
          label: 'Hoàn tất video chuyển động!',
          detail: `Đã animate ${successCount}/${shots.length} cảnh · ${out.totalDuration}s`,
          percent: 100
        }
      });
    } catch (err) {
      updateProject(projectId, {
        status: 'error',
        error: err.message || 'Lỗi khi tạo chuyển động cho phim cũ.',
        progress: {
          step: 0,
          label: 'Lỗi tạo chuyển động',
          detail: err.message || 'Lỗi không xác định',
          percent: 0
        }
      });
    } finally {
      activeJobs.delete(projectId);
    }
  })();
}

export function startAnimateSingleShot(projectId, shotId) {
  if (activeJobs.has(projectId)) {
    const err = new Error('Phim này đang được xử lý, vui lòng chờ hoàn tất.');
    err.statusCode = 409;
    throw err;
  }
  activeJobs.add(projectId);

  (async () => {
    let pendingMotionTask = null;
    let pipelineAborted = false;
    const flushPendingMotion = async () => {
      if (!pendingMotionTask) return;
      const task = pendingMotionTask;
      pendingMotionTask = null;
      await task;
    };
    try {
      const settings = getSettings();
      let project = getProject(projectId);
      if (!project) return;
      const serverUrl = String(settings.motionServerUrl || '').trim();
      if (!serverUrl) {
        throw new Error('Chưa nhập Motion & Lip-Sync Worker URL trong mục Cài đặt API.');
      }
      const projectDir = getProjectDir(projectId);
      const idx = (project.shots || []).findIndex((s) => s.id === shotId);
      if (idx === -1) throw new Error('Không tìm thấy cảnh quay.');

      const shot = project.shots[idx];
      const imgPath = shot.imagePath ? path.join(projectDir, shot.imagePath) : null;
      if (!imgPath || !fs.existsSync(imgPath)) {
        throw new Error('Cảnh này chưa có ảnh gốc để tạo chuyển động.');
      }

      updateProject(projectId, {
        status: 'running',
        error: null,
        progress: {
          step: 2,
          label: `Đang tạo lại chuyển động Cảnh ${idx + 1}...`,
          detail: 'Colab GPU đang render Wan2.1 + Wav2Lip (giữ nguyên ảnh gốc, 0 tốn token ảnh)',
          percent: 40
        }
      });

      const tag = `anim1_${Date.now() % 100000}`;
      const rawName = `shot_${idx}_${tag}_raw.mp4`;
      const clipName = `clip_${idx}_${tag}.mp4`;
      const rawPath = path.join(projectDir, rawName);
      const voicePath = shot.voicePath ? path.join(projectDir, shot.voicePath) : null;

      const prevSingle = idx > 0 ? project.shots[idx - 1] : null;
      const singleRefBridge = prevSingle?.clipPath && fs.existsSync(path.join(projectDir, prevSingle.clipPath))
        ? path.join(projectDir, prevSingle.clipPath)
        : (prevSingle?.imagePath && fs.existsSync(path.join(projectDir, prevSingle.imagePath))
          ? path.join(projectDir, prevSingle.imagePath)
          : null);

      try {
        const res = await animateShotWithWorker({
          serverUrl,
          motionMode: settings.motionMode || 'auto',
          motionQuality: settings.motionQuality || 'balanced',
          style: project.style || 'drama',
          visualPreset: project.visualProfilePreset || settings.stylePreset || '',
          prevEmotion: prevSingle?.emotion || '',
          sameSpeaker: Boolean(prevSingle?.speakerName && shot?.speakerName && prevSingle.speakerName === shot.speakerName),
          shot,
          imagePath: imgPath,
          refFramePath: singleRefBridge,
          voicePath,
          outputPath: rawPath,
          onProgress: ({ stage, elapsedSec }) => {
            updateProject(projectId, {
              progress: {
                step: 2,
                label: `Colab GPU · Cảnh ${idx + 1}: ${formatColabStage(stage)}`,
                detail: `Đã chạy ${Math.round(elapsedSec)}s (0 tốn token vẽ ảnh)`,
                percent: Math.min(78, 35 + Math.round(Math.min(elapsedSec, 90) / 90 * 40))
              }
            });
          }
        });
        await normalizeVideoClip({
          inputName: rawName,
          outputName: clipName,
          projectDir,
          durationSec: shot.durationSec || 4,
          impactFlash: project.style === 'action' || shot.sfx === 'hit'
        });

        const latest = getProject(projectId);
        if (!latest) return;
        const shots = [...(latest.shots || [])];
        const lIdx = shots.findIndex((s) => s.id === shotId);
        if (lIdx === -1) throw new Error('Không tìm thấy cảnh quay.');
        shots[lIdx] = {
          ...shots[lIdx],
          clipPath: clipName,
          motionApplied: true,
          motionModeUsed: res?.modeUsed || 'both',
          motionError: null,
          needsRerender: false,
          status: 'done'
        };
        project = updateProject(projectId, {
          shots,
          progress: {
            step: 3,
            label: `Đang ghép lại video với Cảnh ${idx + 1} mới...`,
            detail: 'FFmpeg xuất bản hoàn chỉnh',
            percent: 85
          }
        });
      } finally {
        try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch { /* ignore */ }
      }

      const out = await assembleFinalVideo({
        project,
        projectDir,
        subtitleBurnIn: settings.subtitleBurnIn,
        bgmVolume: settings.bgmVolume,
        sfxEnabled: settings.sfxEnabled,
        xfadeEnabled: settings.xfadeEnabled !== false
      });

      updateProject(projectId, {
        status: 'completed',
        outputVideo: out.outputVideo,
        outputSrt: out.outputSrt,
        actualDuration: out.totalDuration,
        progress: {
          step: 3,
          label: `Đã cập nhật chuyển động Cảnh ${idx + 1}!`,
          detail: `Video 1080×1920 (${out.totalDuration}s) đã sẵn sàng`,
          percent: 100
        }
      });
    } catch (err) {
      updateProject(projectId, {
        status: 'error',
        error: err.message || 'Lỗi khi tạo lại chuyển động cảnh.',
        progress: {
          step: 0,
          label: 'Lỗi tạo lại chuyển động cảnh',
          detail: err.message || 'Lỗi không xác định',
          percent: 0
        }
      });
    } finally {
      activeJobs.delete(projectId);
    }
  })();
}
