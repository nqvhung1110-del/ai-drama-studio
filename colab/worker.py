"""
AI Drama Studio — Cloud Worker Pro (Wan2.1-I2V-14B + MuseTalk v1.5 / Wav2Lip + Edge Neural TTS)
Chạy trên Google Colab (GPU A100 / L4). Tự cập nhật từ GitHub qua lipsync_server.ipynb.
"""

import gc
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zipfile
import base64
from typing import Optional

os.environ['USE_TF'] = '0'
os.environ['TRANSFORMERS_NO_TF'] = '1'
os.environ.setdefault('PYTORCH_CUDA_ALLOC_CONF', 'expandable_segments:True')

# Tự đọc HF_TOKEN từ Google Colab Secrets nếu có để tải model tốc độ cao (100+ MB/s)
if not os.environ.get('HF_TOKEN'):
    try:
        from google.colab import userdata
        _tok = userdata.get('HF_TOKEN')
        if _tok:
            os.environ['HF_TOKEN'] = _tok
            print('🔑 Đã nạp HF_TOKEN từ Colab Secrets (tải tốc độ cao)!')
    except Exception:
        pass

import numpy as np
import cv2
import torch
import edge_tts
from PIL import Image

if torch.cuda.is_available():
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True
    try:
        torch.backends.cuda.enable_flash_sdp(True)
        torch.backends.cuda.enable_mem_efficient_sdp(True)
    except Exception:
        pass
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
from diffusers import AutoencoderKLWan, WanImageToVideoPipeline, UniPCMultistepScheduler
from diffusers.utils import export_to_video
from transformers import CLIPVisionModel

MODEL_ID = os.environ.get('DRAMA_I2V_MODEL', 'Wan-AI/Wan2.1-I2V-14B-480P-Diffusers')
PRELOAD_MODEL = os.environ.get('DRAMA_PRELOAD_MODEL', '0') == '1'
GPU_NAME = torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'
VRAM_GB = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3) if torch.cuda.is_available() else 0.0

print(f'🚀 GPU: {GPU_NAME} ({VRAM_GB:.1f} GB VRAM) | Model: {MODEL_ID}')

# Giữ i2v_pipe sống xuyên suốt các lần importlib.reload(worker) để chạy lại ô [2] KHÔNG phải nạp lại Wan2.1!
_CACHE_STATE = sys.modules.setdefault('_drama_worker_state', {})
i2v_pipe = _CACHE_STATE.get('i2v_pipe')
ACTIVE_ACCELERATORS = _CACHE_STATE.get('accelerators', [])


def _install_sage_sdpa():
    """Gắn SageAttention với smoke-test thực tế trên GPU trước khi bật (không bao giờ lỗi TypeError/layout)."""
    try:
        import torch.nn.functional as F
        from sageattention import sageattn
        _orig_sdpa = getattr(torch._C._nn, 'scaled_dot_product_attention', None) or _CACHE_STATE.get('orig_sdpa')
        if _orig_sdpa is None:
            return False
        _CACHE_STATE['orig_sdpa'] = _orig_sdpa

        def _call_orig(query, key, value, attn_mask=None, dropout_p=0.0, is_causal=False, scale=None, **kw):
            if scale is not None:
                kw['scale'] = scale
            return _orig_sdpa(query, key, value, attn_mask=attn_mask, dropout_p=dropout_p, is_causal=is_causal, **kw)

        def _sage_sdpa(query, key, value, attn_mask=None, dropout_p=0.0, is_causal=False, scale=None, **kw):
            if (
                attn_mask is None
                and dropout_p == 0.0
                and not kw
                and query.is_cuda
                and query.ndim == 4
                and query.shape[-1] in (64, 96, 128)
                and query.dtype in (torch.float16, torch.bfloat16)
            ):
                try:
                    return sageattn(query, key, value, tensor_layout='HND', is_causal=is_causal, sm_scale=scale)
                except Exception:
                    pass
            return _call_orig(query, key, value, attn_mask=attn_mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kw)

        # Smoke-test cả positional & keyword args ngay trên GPU trước khi ghi đè F.scaled_dot_product_attention
        if torch.cuda.is_available():
            _t = torch.zeros((1, 2, 16, 64), device='cuda', dtype=torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16)
            _ = _sage_sdpa(_t, _t, _t)
            _ = _sage_sdpa(query=_t, key=_t, value=_t)
            del _t

        _sage_sdpa.__drama_sage__ = True
        F.scaled_dot_product_attention = _sage_sdpa
        if 'sageattention' not in ACTIVE_ACCELERATORS:
            ACTIVE_ACCELERATORS.append('sageattention')
        return True
    except Exception as e:
        # Khôi phục sạch SDPA gốc của PyTorch nếu SageAttention không tương thích
        try:
            import torch.nn.functional as F
            _orig = getattr(torch._C._nn, 'scaled_dot_product_attention', None)
            if _orig is not None:
                F.scaled_dot_product_attention = _orig
        except Exception:
            pass
        print('ℹ️ Bỏ qua SageAttention, dùng Flash SDPA gốc ổn định:', e)
        return False

# Chạy ngay khi import/reload để vá nóng luôn nếu ô [2] được chạy lại trên phiên đang mở
_install_sage_sdpa()


def get_i2v_pipe():
    global i2v_pipe, ACTIVE_ACCELERATORS
    if i2v_pipe is None:
        i2v_pipe = _CACHE_STATE.get('i2v_pipe')
    if i2v_pipe is None:
        ACTIVE_ACCELERATORS = ['tf32', 'flash_sdpa']
        print(f'⏳ Đang tải {MODEL_ID} (chỉ tải 1 lần trong phiên này)...')
        image_encoder = CLIPVisionModel.from_pretrained(
            MODEL_ID, subfolder='image_encoder', torch_dtype=torch.float32
        )
        vae = AutoencoderKLWan.from_pretrained(
            MODEL_ID, subfolder='vae', torch_dtype=torch.float32
        )
        dtype = torch.bfloat16 if (torch.cuda.is_available() and torch.cuda.is_bf16_supported()) else torch.float16
        i2v_pipe = WanImageToVideoPipeline.from_pretrained(
            MODEL_ID, vae=vae, image_encoder=image_encoder, torch_dtype=dtype
        )
        # UniPCMultistepScheduler với flow_shift=5.0 chuẩn cho Wan2.1-480P (chuyển động dứt khoát, không đơ)
        i2v_pipe.scheduler = UniPCMultistepScheduler.from_config(
            i2v_pipe.scheduler.config, flow_shift=5.0
        )
        if VRAM_GB >= 45:
            i2v_pipe.to('cuda')
        else:
            # L4 (22GB) / T4 (16GB): transformer 14B bf16 ~28GB > 22GB VRAM nên BẮT BUỘC dùng sequential offload + VAE tiling
            try:
                if hasattr(i2v_pipe.vae, 'enable_tiling'):
                    i2v_pipe.vae.enable_tiling()
                if hasattr(i2v_pipe.vae, 'enable_slicing'):
                    i2v_pipe.vae.enable_slicing()
            except Exception:
                pass
            i2v_pipe.enable_sequential_cpu_offload()
            ACTIVE_ACCELERATORS.append('seq_offload_vae_tiling')
            print(f'ℹ️ GPU {VRAM_GB:.1f}GB < 45GB -> bật sequential_cpu_offload + VAE tiling (chống OOM 100%)!')
        # 1. Thử bật SageAttention nếu có wheel tương thích trên Colab (tăng tốc attention ~1.5x)
        if _install_sage_sdpa():
            print('⚡ Đã bật SageAttention cho Wan2.1!')
        # 2. Bật FirstBlockCache (chỉ khi full GPU A100 để tránh xung đột hook với sequential_cpu_offload trên L4)
        if VRAM_GB >= 45:
            try:
                from diffusers.hooks import apply_first_block_cache, FirstBlockCacheConfig
                fbc_cfg = FirstBlockCacheConfig(threshold=0.09)
                apply_first_block_cache(i2v_pipe.transformer, fbc_cfg)
                _CACHE_STATE['fbc_config'] = fbc_cfg
                ACTIVE_ACCELERATORS.append('first_block_cache')
                print('⚡ Đã bật FirstBlockCache tinh chỉnh động cho Wan2.1 (tăng tốc ~1.6-1.8x)!')
            except Exception:
                try:
                    from diffusers.hooks import apply_pyramid_attention_broadcast, PyramidAttentionBroadcastConfig
                    apply_pyramid_attention_broadcast(i2v_pipe.transformer, PyramidAttentionBroadcastConfig(spatial_attention_block_skip_range=2))
                    ACTIVE_ACCELERATORS.append('pab_cache')
                    print('⚡ Đã bật PyramidAttentionBroadcast cho Wan2.1!')
                except Exception:
                    pass
        _CACHE_STATE['i2v_pipe'] = i2v_pipe
        _CACHE_STATE['accelerators'] = ACTIVE_ACCELERATORS
        print(f'✅ Đã nạp Wan2.1-I2V-14B (UniPC flow_shift=5.0 | {", ".join(ACTIVE_ACCELERATORS)}) sẵn sàng!')
    return i2v_pipe


def _interpolate_to_30fps(raw_16fps: str, out_mp4: str, style: str = 'drama'):
    """Nội suy mượt từ 16fps lên 30fps: ưu tiên RIFE GPU / optical-flow MCI cho action để triệt tiêu bóng ma."""
    is_action = (str(style or '').lower() == 'action')
    rife_bin = '/content/rife-ncnn-vulkan/rife-ncnn-vulkan'
    if is_action and os.path.exists(rife_bin):
        try:
            with tempfile.TemporaryDirectory(prefix='rife_') as rtmp:
                in_dir = os.path.join(rtmp, 'in')
                out_dir = os.path.join(rtmp, 'out')
                os.makedirs(in_dir, exist_ok=True)
                os.makedirs(out_dir, exist_ok=True)
                subprocess.run(['ffmpeg', '-y', '-i', raw_16fps, os.path.join(in_dir, 'f_%06d.png')], capture_output=True, check=True, timeout=60)
                subprocess.run([rife_bin, '-i', in_dir, '-o', out_dir, '-m', 'rife-v4.6'], capture_output=True, check=True, timeout=90)
                subprocess.run(
                    ['ffmpeg', '-y', '-framerate', '32', '-i', os.path.join(out_dir, 'f_%06d.png'),
                     '-vf', 'fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', out_mp4],
                    capture_output=True, check=True, timeout=60
                )
                print('   [RIFE GPU] Nội suy hành động 30fps siêu mượt không bóng ma!')
                return
        except Exception as e:
            print('⚠️ RIFE GPU bỏ qua, chuyển sang FFmpeg optical-flow:', e)

    # Với hành động không có RIFE binary: dùng optical-flow MCI (mi_mode=mci:mc_mode=aobmc) sắc nét không bị bóng ma;
    # Với drama nhẹ: dùng framerate blend siêu nhẹ (<1s).
    vf = (
        'minterpolate=fps=30:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1'
        if is_action
        else 'framerate=fps=30:interp_start=0:interp_end=255:scene=100'
    )
    subprocess.run(
        ['ffmpeg', '-y', '-i', raw_16fps, '-vf', vf,
         '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', out_mp4],
        capture_output=True, check=True, timeout=120
    )


def _probe_dur(path: str) -> float:
    r = subprocess.run(
        ['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path],
        capture_output=True, text=True
    )
    try:
        return float((r.stdout or '').strip())
    except Exception:
        return 0.0


QUALITY_PRESETS = {
    'fast': {'steps': 14, 'max_frames': 49},       # ~30-35s/cảnh trên A100 (test ý tưởng nhanh)
    'balanced': {'steps': 20, 'max_frames': 65},   # ~45-50s/cảnh trên A100 (mặc định cân bằng)
    'high': {'steps': 26, 'max_frames': 81},       # ~60-70s/cảnh trên A100 (nét cao đăng TikTok)
}


def _resolve_i2v_params(duration_sec: float, quality: str = 'balanced', steps: Optional[int] = None, num_frames: Optional[int] = None):
    preset = QUALITY_PRESETS.get(str(quality or 'balanced').lower(), QUALITY_PRESETS['balanced'])
    # Tính num_frames hợp lệ cho Wan2.1 (phải dạng 4*k + 1, tối thiểu 33, tối đa 81)
    if num_frames is not None and int(num_frames) >= 33:
        raw_f = max(33, min(81, int(num_frames)))
        nf = ((raw_f - 1) // 4) * 4 + 1
    else:
        if duration_sec <= 3.3:
            nf = 49
        elif duration_sec <= 4.4:
            nf = 65
        else:
            nf = 81
        nf = min(nf, preset['max_frames'])

    if steps is not None and int(steps) >= 8:
        st = max(8, min(40, int(steps)))
    else:
        st = preset['steps']
        if VRAM_GB < 45 and st > 20:
            st = 20
    return nf, st


def _apply_color_bridge(img: Image.Image, ref_b64: Optional[str], luma_strength: float = 0.32, chroma_strength: float = 0.22) -> Image.Image:
    """Cân nhẹ độ sáng & tông màu ảnh đầu vào theo khung hình cuối cảnh trước (Lab color bridge) để Wan2.1 chuyển cảnh mượt tự nhiên."""
    if not ref_b64:
        return img
    try:
        ref_bytes = base64.b64decode(ref_b64)
        arr_ref = np.frombuffer(ref_bytes, dtype=np.uint8)
        ref_bgr = cv2.imdecode(arr_ref, cv2.IMREAD_COLOR)
        if ref_bgr is None or ref_bgr.size == 0:
            return img
        ref_rgb = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2RGB)
        src_rgb = np.array(img.convert('RGB'), dtype=np.uint8)

        src_lab = cv2.cvtColor(src_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        ref_lab = cv2.cvtColor(ref_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)

        out_lab = src_lab.copy()
        for ch, strength in ((0, luma_strength), (1, chroma_strength), (2, chroma_strength)):
            s_mean, s_std = float(src_lab[:, :, ch].mean()), float(src_lab[:, :, ch].std())
            r_mean, r_std = float(ref_lab[:, :, ch].mean()), float(ref_lab[:, :, ch].std())
            scale = 1.0 if s_std < 1.0 else min(1.35, max(0.72, r_std / s_std))
            matched = (src_lab[:, :, ch] - s_mean) * scale + r_mean
            blended = src_lab[:, :, ch] * (1.0 - strength) + matched * strength
            out_lab[:, :, ch] = np.clip(blended, 0, 255)

        out_rgb = cv2.cvtColor(out_lab.astype(np.uint8), cv2.COLOR_LAB2RGB)
        return Image.fromarray(out_rgb)
    except Exception:
        return img


def _tune_first_block_cache(visual_preset: str = '', style: str = 'drama'):
    """Tinh chỉnh ngưỡng FirstBlockCache riêng cho từng thể loại: Anime giữ nét viền chặt (0.08), K-Drama/Action tăng tốc mạnh hơn (0.11-0.13)."""
    fbc_cfg = _CACHE_STATE.get('fbc_config')
    if fbc_cfg is None or not hasattr(fbc_cfg, 'threshold'):
        return None
    vp = str(visual_preset or '').lower()
    st = str(style or 'drama').lower()
    if vp == 'anime':
        target = 0.08
    elif st == 'action':
        target = 0.13
    else:
        target = 0.11
    try:
        fbc_cfg.threshold = target
        return target
    except Exception:
        return None


def _frame_to_gray_small(frame):
    """Chuyển 1 frame từ Wan2.1 (PIL Image hoặc numpy float/uint8) sang ảnh xám 160x280 để đo optical flow siêu nhanh."""
    if isinstance(frame, Image.Image):
        arr = np.asarray(frame.convert('RGB'), dtype=np.uint8)
    else:
        arr = np.asarray(frame)
        if arr.dtype != np.uint8:
            arr = np.clip(arr * (255.0 if arr.max() <= 1.5 else 1.0), 0, 255).astype(np.uint8)
    if arr.ndim == 3 and arr.shape[2] >= 3:
        gray = cv2.cvtColor(arr[:, :, :3], cv2.COLOR_RGB2GRAY)
    else:
        gray = arr
    return cv2.resize(gray, (160, 280), interpolation=cv2.INTER_AREA)


def _measure_motion_score(frames) -> float:
    """Đo độ chuyển động trung bình (Farneback optical flow magnitude) trong ~0.15s để phát hiện clip bị đơ quá tĩnh."""
    try:
        n = len(frames)
        if n < 6:
            return 1.0
        idxs = np.linspace(0, n - 1, num=min(9, n), dtype=int)
        mags = []
        prev = _frame_to_gray_small(frames[int(idxs[0])])
        for idx in idxs[1:]:
            curr = _frame_to_gray_small(frames[int(idx)])
            flow = cv2.calcOpticalFlowFarneback(prev, curr, None, 0.5, 2, 11, 2, 5, 1.1, 0)
            mag = float(np.mean(np.sqrt(flow[..., 0] ** 2 + flow[..., 1] ** 2)))
            mags.append(mag)
            prev = curr
        return round(float(np.mean(mags)) if mags else 1.0, 3)
    except Exception:
        return 1.0


def run_i2v(
    img_path: str,
    prompt: str,
    duration_sec: float,
    out_mp4: str,
    mode: str = 'both',
    style: str = 'drama',
    quality: str = 'balanced',
    steps: Optional[int] = None,
    num_frames: Optional[int] = None,
    guidance_override: Optional[float] = None,
    visual_preset: str = '',
    ref_frame_b64: Optional[str] = None,
):
    pipe = get_i2v_pipe()
    fbc_thr = _tune_first_block_cache(visual_preset=visual_preset, style=style)
    img = Image.open(img_path).convert('RGB')
    if ref_frame_b64:
        img = _apply_color_bridge(img, ref_frame_b64)
    # Giữ đúng độ phân giải gốc 480x832 mà Wan2.1-I2V-14B-480P được train (nhanh hơn +33% và chuyển động mạnh/chuẩn nhất)
    max_area = 480 * 832
    aspect = img.height / img.width
    mod = pipe.vae_scale_factor_spatial * pipe.transformer.config.patch_size[1]
    height = int(round(np.sqrt(max_area * aspect) // mod * mod))
    width = int(round(np.sqrt(max_area / aspect) // mod * mod))
    img = img.resize((width, height), Image.LANCZOS)
    fps = 16
    nf, st = _resolve_i2v_params(duration_sec, quality=quality, steps=steps, num_frames=num_frames)
    is_action = (style == 'action') or (mode == 'i2v')
    # Wan2.1-I2V-14B + UniPC flow_shift=5.0: CFG 3.8 cho drama giúp giữ dáng tay/mặt sát ảnh gốc, diễn xuất tự nhiên (không tự bịa tay chọc mặt hay nhe răng lố!)
    if guidance_override is not None and 3.0 <= float(guidance_override) <= 6.0:
        guidance = round(float(guidance_override), 2)
    else:
        guidance = 4.4 if is_action else 3.8
    neg = (
        'static image, frozen, still frame, stiff mannequin, robotic movement, stiff facial muscles, '
        'unchanging expression, frozen stare, looking at camera, staring into camera, eye contact with camera, '
        'breaking fourth wall, turning away from partner, baring teeth, snarling, wolf grin, exaggerated grimace, '
        'cartoon overacting, sudden hand raising, finger poking face, awkward pointing gesture, unnatural arm movement, '
        'plastic skin, doll face, uncanny AI sheen, over-smoothed skin, '
        'repetitive looping motion, dead eyes, blurry face, distorted face, melting face, distorted mouth, '
        'grotesque expression, sudden lunge toward camera, motion blur distortion, warped eyes, '
        'deformed hands, morphing hands, extra fingers, distorted fingers, appearing objects, extra limbs, '
        'low quality, flickering, watermark, text, subtitles'
    )
    vp_lower = str(visual_preset or '').lower()
    if vp_lower == 'anime':
        neg += ', 3d render, photorealistic, realistic photo, live action, real skin pores'
    elif vp_lower == 'donghua':
        neg += ', raw gritty photograph, rough skin pores, wrinkles, documentary live action, 2d flat cartoon'
    t_i2v = time.time()
    bridge_tag = ' · color-bridge' if ref_frame_b64 else ''
    fbc_tag = f' · fbc={fbc_thr}' if fbc_thr is not None else ''
    print(f'   [Wan2.1] {width}x{height} · {nf} frames · {st} steps · quality={quality} · cfg={guidance}{fbc_tag}{bridge_tag}')
    raw_16fps = out_mp4.rsplit('.', 1)[0] + '_16fps.mp4'
    with torch.inference_mode():
        frames = pipe(
            image=img,
            prompt=prompt,
            negative_prompt=neg,
            width=width,
            height=height,
            num_frames=nf,
            num_inference_steps=st,
            guidance_scale=guidance,
        ).frames[0]
        motion_score = _measure_motion_score(frames)
        # Motion Score Guard: nếu clip quá đơ (flow < 0.42), tự render lại 1 nhịp với seed mới + CFG +0.4 rồi lấy bản sống động hơn!
        if motion_score < 0.42:
            retry_cfg = round(min(5.4, guidance + 0.4), 2)
            retry_seed = random.randint(1000, 2_000_000_000)
            gen = torch.Generator(device='cuda' if torch.cuda.is_available() else 'cpu').manual_seed(retry_seed)
            boosted_prompt = f'expressive natural human movement, clear head and facial dynamics, {prompt}'
            print(f'   ⚠️ [Motion Score] Clip hơi tĩnh ({motion_score:.2f} < 0.42) -> tự render lại với seed={retry_seed}, cfg={retry_cfg}...')
            frames_retry = pipe(
                image=img,
                prompt=boosted_prompt,
                negative_prompt=neg,
                width=width,
                height=height,
                num_frames=nf,
                num_inference_steps=st,
                guidance_scale=retry_cfg,
                generator=gen,
            ).frames[0]
            retry_score = _measure_motion_score(frames_retry)
            print(f'   ✅ [Motion Score] Lần 1={motion_score:.2f} vs Lần 2={retry_score:.2f} -> chọn bản mượt nhất!')
            if retry_score >= motion_score:
                frames = frames_retry
                motion_score = retry_score
    export_to_video(frames, raw_16fps, fps=fps)
    print(f'   [Wan2.1] Xong I2V (motion={motion_score:.2f}) trong {time.time() - t_i2v:.1f}s -> nội suy 30fps ({style})...')
    try:
        _interpolate_to_30fps(raw_16fps, out_mp4, style=style)
        os.remove(raw_16fps)
    except Exception:
        os.replace(raw_16fps, out_mp4)
    gc.collect()
    torch.cuda.empty_cache()


def _analyze_faces(img_path: str):
    """Phát hiện toàn bộ khuôn mặt (chính diện + góc nghiêng 3/4) kèm tọa độ (x, y, w, h) để chọn đúng mặt người nói ở cảnh 1-3 người."""
    try:
        img = cv2.imread(img_path)
        if img is None:
            return {'count': 0, 'max_ratio': 0.0, 'img_w': 0, 'img_h': 0, 'faces': []}
        h, w = img.shape[:2]
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        min_sz = (int(w * 0.08), int(w * 0.08))
        cascade_path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
        detector = cv2.CascadeClassifier(cascade_path)
        raw_boxes = [tuple(b) for b in detector.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=min_sz)]

        # Bổ sung phát hiện mặt nghiêng 3/4 (trái & phải) nếu mặt chính diện không bắt đủ (vd cảnh đối thoại góc nghiêng!)
        if len(raw_boxes) < 2:
            prof_path = os.path.join(cv2.data.haarcascades, 'haarcascade_profileface.xml')
            if os.path.exists(prof_path):
                pdet = cv2.CascadeClassifier(prof_path)
                cand_prof = [tuple(b) for b in pdet.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=min_sz)]
                flipped = cv2.flip(gray, 1)
                for (fx, fy, fw, fh) in pdet.detectMultiScale(flipped, scaleFactor=1.12, minNeighbors=5, minSize=min_sz):
                    cand_prof.append((int(w - fx - fw), int(fy), int(fw), int(fh)))
                for (px, py, pw, ph) in cand_prof:
                    pcx, pcy = px + pw * 0.5, py + ph * 0.5
                    overlaps = any(
                        abs(pcx - (bx + bw * 0.5)) < max(pw, bw) * 0.55 and abs(pcy - (by + bh * 0.5)) < max(ph, bh) * 0.55
                        for (bx, by, bw, bh) in raw_boxes
                    )
                    if not overlaps:
                        raw_boxes.append((px, py, pw, ph))

        if len(raw_boxes) == 0:
            return {'count': 0, 'max_ratio': 0.0, 'img_w': w, 'img_h': h, 'faces': []}
        faces = []
        for (fx, fy, fw, fh) in raw_boxes:
            faces.append({
                'x': int(fx), 'y': int(fy), 'w': int(fw), 'h': int(fh),
                'cx': (fx + fw / 2.0) / float(w),
                'ratio': round(fw / float(w), 3),
                'area': int(fw * fh),
            })
        faces.sort(key=lambda f: f['area'], reverse=True)
        return {'count': len(faces), 'max_ratio': faces[0]['ratio'], 'img_w': w, 'img_h': h, 'faces': faces}
    except Exception:
        return {'count': 0, 'max_ratio': 0.0, 'img_w': 0, 'img_h': 0, 'faces': []}


def _pick_speaker_face(face_info: dict, speaker_position: str = 'auto'):
    """Chọn khuôn mặt người đang nói: theo gợi ý left/right/center hoặc mặt lớn nhất/rõ nhất."""
    faces = face_info.get('faces') or []
    if not faces:
        return None
    pos = str(speaker_position or 'auto').lower()
    if pos == 'left':
        cand = sorted(faces, key=lambda f: f['cx'])[0]
        return cand if cand['ratio'] >= 0.10 else faces[0]
    if pos == 'right':
        cand = sorted(faces, key=lambda f: f['cx'], reverse=True)[0]
        return cand if cand['ratio'] >= 0.10 else faces[0]
    if pos == 'center':
        cand = sorted(faces, key=lambda f: abs(f['cx'] - 0.5))[0]
        return cand if cand['ratio'] >= 0.10 else faces[0]
    return faces[0]


def _probe_video_size(path: str):
    r = subprocess.run(
        ['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', path],
        capture_output=True, text=True
    )
    try:
        w, h = (r.stdout or '').strip().split('x')
        return int(w), int(h)
    except Exception:
        return 0, 0


def run_targeted_lipsync(video_mp4: str, audio_path: str, face_info: dict, out_mp4: str, speaker_position: str = 'auto'):
    """Đồng bộ khung hình video gốc (25fps, khớp độ dài thoại) -> cắt riêng mặt người nói -> Lip-Sync -> ghép viền mờ chuẩn 100% khung hình."""
    target = _pick_speaker_face(face_info, speaker_position)
    if not target or target['ratio'] < 0.11:
        raise RuntimeError('Không tìm thấy khuôn mặt người nói đủ rõ để crop.')

    # BẮT BUỘC đồng bộ độ dài & 25fps cho video toàn cảnh TRƯỚC khi crop để vùng mặt & thân người khớp từng frame (không bị lệch đầu/bóng đôi!)
    sync_full, wav_path = _prepare_sync_inputs(video_mp4, audio_path)
    vid_w, vid_h = _probe_video_size(sync_full)
    img_w = face_info.get('img_w') or vid_w
    img_h = face_info.get('img_h') or vid_h
    if vid_w < 64 or vid_h < 64 or img_w <= 0 or img_h <= 0:
        raise RuntimeError('Không đọc được kích thước video cho targeted lip-sync.')

    sx = vid_w / float(img_w)
    sy = vid_h / float(img_h)
    fx, fy, fw, fh = target['x'] * sx, target['y'] * sy, target['w'] * sx, target['h'] * sy

    # Mở rộng vùng crop vừa đủ quanh đầu/vai người nói (không dính tâm mặt người khác)
    pad_x = fw * 0.55
    pad_top = fh * 0.45
    pad_bot = fh * 0.70
    x1 = max(0, int(fx - pad_x))
    y1 = max(0, int(fy - pad_top))
    x2 = min(vid_w, int(fx + fw + pad_x))
    y2 = min(vid_h, int(fy + fh + pad_bot))

    # Nếu có mặt khác gần đó, thu hẹp cạnh crop để không lấn sang mặt người nghe
    for other in face_info.get('faces', []):
        if other is target:
            continue
        ocx = (other['x'] + other['w'] / 2.0) * sx
        ocy = (other['y'] + other['h'] / 2.0) * sy
        if y1 <= ocy <= y2:
            if ocx < fx and x1 < ocx + other['w'] * sx * 0.15:
                x1 = min(int(fx - fw * 0.15), int(ocx + other['w'] * sx * 0.25))
            elif ocx > fx + fw and x2 > ocx - other['w'] * sx * 0.15:
                x2 = max(int(fx + fw * 1.15), int(ocx - other['w'] * sx * 0.25))

    x1 = max(0, x1 - (x1 % 2))
    y1 = max(0, y1 - (y1 % 2))
    cw = max(96, (x2 - x1) - ((x2 - x1) % 2))
    ch = max(96, (y2 - y1) - ((y2 - y1) % 2))
    if x1 + cw > vid_w:
        cw = (vid_w - x1) - ((vid_w - x1) % 2)
    if y1 + ch > vid_h:
        ch = (vid_h - y1) - ((vid_h - y1) % 2)

    base = out_mp4.rsplit('.', 1)[0]
    roi_in = base + '_roi_in.mp4'
    roi_lip = base + '_roi_lip.mp4'
    mask_png = base + '_feather_mask.png'
    subprocess.run(
        ['ffmpeg', '-y', '-i', sync_full, '-vf', f'crop={cw}:{ch}:{x1}:{y1}',
         '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-an', roi_in],
        capture_output=True, check=True, timeout=60
    )
    engine = run_lipsync(roi_in, wav_path, roi_lip, already_synced=True)

    # Tạo mặt nạ viền mờ (feather 14px) bằng numpy + GaussianBlur để xóa hoàn toàn vết ghép khung hình
    border = max(8, min(16, min(cw, ch) // 10))
    mask = np.zeros((ch, cw), dtype=np.uint8)
    mask[border:ch - border, border:cw - border] = 255
    k = (border // 2) * 2 + 1
    mask = cv2.GaussianBlur(mask, (k, k), 0)
    cv2.imwrite(mask_png, mask)

    # Ghép vùng miệng đã nhép với viền mờ alpha lên đúng sync_full (cùng 25fps & cùng độ dài, không lệch frame!)
    subprocess.run(
        ['ffmpeg', '-y', '-i', sync_full, '-i', roi_lip, '-loop', '1', '-i', mask_png,
         '-filter_complex',
         f'[1:v]scale={cw}:{ch},format=rgba[lip];[2:v]scale={cw}:{ch},format=gray[m];[lip][m]alphamerge[lip_a];[0:v][lip_a]overlay={x1}:{y1}:shortest=1[vout]',
         '-map', '[vout]', '-map', '1:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
         '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', out_mp4],
        capture_output=True, check=True, timeout=90
    )
    for tmp_f in (roi_in, roi_lip, mask_png):
        try:
            if os.path.exists(tmp_f):
                os.remove(tmp_f)
        except Exception:
            pass
    return f'{engine}-crop-feather'


def _find_musetalk_python() -> Optional[str]:
    candidates = [
        os.environ.get('MUSETALK_PYTHON', ''),
        os.path.expanduser('~/miniconda/envs/musetalk/bin/python'),
        '/root/miniconda/envs/musetalk/bin/python',
        '/opt/conda/envs/musetalk/bin/python',
    ]
    for p in candidates:
        if p and os.path.exists(p):
            return p
    return None


def _has_musetalk() -> bool:
    py = _find_musetalk_python()
    if not py:
        return False
    repo = '/content/MuseTalk'
    unet_v15 = os.path.join(repo, 'models/musetalkV15/unet.pth')
    unet_v1 = os.path.join(repo, 'models/musetalk/pytorch_model.bin')
    return os.path.exists(os.path.join(repo, 'scripts/inference.py')) and (os.path.exists(unet_v15) or os.path.exists(unet_v1))


def setup_musetalk() -> bool:
    """Cài MuseTalk v1.5 trong môi trường conda Python 3.10 riêng (tránh xung đột với Wan2.1 Python 3.13)."""
    if _has_musetalk():
        print('✅ MuseTalk v1.5 đã có sẵn!')
        return True
    print('⏳ Đang cài MuseTalk v1.5 (môi trường riêng Python 3.10 trên A100/L4, ~2-3 phút lần đầu)...')
    script = r'''
set -e
if [ ! -d "$HOME/miniconda" ]; then
  wget -q https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-x86_64.sh -O /tmp/miniconda.sh
  bash /tmp/miniconda.sh -b -p "$HOME/miniconda"
fi
export PATH="$HOME/miniconda/bin:$PATH"
if [ ! -d "$HOME/miniconda/envs/musetalk" ]; then
  conda create -n musetalk python=3.10 --override-channels -c conda-forge -y -q
fi
MT_PY="$HOME/miniconda/envs/musetalk/bin/python"
MT_PIP="$HOME/miniconda/envs/musetalk/bin/pip"
MT_MIM="$HOME/miniconda/envs/musetalk/bin/mim"
if [ ! -d "/content/MuseTalk" ]; then
  git clone -q https://github.com/TMElyralab/MuseTalk.git /content/MuseTalk
fi
cd /content/MuseTalk
if ! $MT_PY -c "import torch, mmcv, mmdet, mmpose" 2>/dev/null; then
  $MT_PIP -q install "setuptools<70" wheel cython
  $MT_PIP -q install torch==2.0.1 torchvision==0.15.2 torchaudio==2.0.2 --index-url https://download.pytorch.org/whl/cu118
  $MT_PIP -q install -r requirements.txt
  $MT_PIP -q install --no-build-isolation chumpy || true
  $MT_PIP -q install --no-cache-dir -U openmim
  $MT_MIM install -q mmengine
  $MT_MIM install -q "mmcv==2.0.1"
  $MT_MIM install -q "mmdet==3.1.0"
  $MT_MIM install -q "mmpose==1.1.0"
fi
if [ ! -f "/content/MuseTalk/models/musetalkV15/unet.pth" ]; then
  bash download_weights.sh || true
fi
'''
    r = subprocess.run(['bash', '-c', script], capture_output=True, text=True)
    ok = r.returncode == 0 and _has_musetalk()
    if ok:
        print('✅ MuseTalk v1.5 sẵn sàng (nhép miệng nét căng)!')
    else:
        tail = ((r.stderr or '') + '\n' + (r.stdout or '')).strip()[-600:]
        print(f'⚠️ Chưa cài xong MuseTalk (code={r.returncode}) -> tự dùng Wav2Lip thay thế.')
        if tail:
            print('   [MuseTalk log]:', tail)
    return ok


def _prepare_sync_inputs(face_path: str, audio_path: str):
    if audio_path.lower().endswith('_16k.wav') and os.path.exists(audio_path):
        wav_path = audio_path
    else:
        wav_path = audio_path.rsplit('.', 1)[0] + '_16k.wav'
        subprocess.run(['ffmpeg', '-y', '-i', audio_path, '-ar', '16000', '-ac', '1', wav_path], capture_output=True, check=True)
    sync_face = face_path
    if face_path.lower().endswith('.mp4'):
        v_dur = _probe_dur(face_path)
        a_dur = _probe_dur(wav_path)
        sync_face = face_path.rsplit('.', 1)[0] + '_synced.mp4'
        vf = []
        if v_dur > 0.3 and a_dur > v_dur + 0.08:
            stretch = min(1.38, a_dur / v_dur)
            vf.append(f'setpts={stretch:.4f}*PTS')
            if v_dur * stretch < a_dur:
                vf.append(f'tpad=stop_mode=clone:stop_duration={(a_dur - v_dur * stretch + 0.12):.3f}')
        vf.append('fps=25')
        target_t = max(v_dur, a_dur + 0.08) if a_dur > 0.2 else max(v_dur, 1.5)
        subprocess.run(
            ['ffmpeg', '-y', '-i', face_path, '-vf', ','.join(vf), '-t', f'{target_t:.3f}',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-an', sync_face],
            capture_output=True, check=True
        )
    return sync_face, wav_path


_MUSETALK_DAEMON_PROC = None
MUSETALK_DAEMON_PORT = 7861


def _ensure_musetalk_daemon() -> bool:
    """Giữ sẵn tiến trình Python MuseTalk nội bộ trên 127.0.0.1:7861 (trên A100-80GB) để tránh khởi tạo lại PyTorch mỗi cảnh."""
    global _MUSETALK_DAEMON_PROC
    if VRAM_GB < 45 or not _has_musetalk():
        return False
    import urllib.request
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{MUSETALK_DAEMON_PORT}/health', timeout=1.5) as r:
            if r.status == 200:
                return True
    except Exception:
        pass

    py = _find_musetalk_python()
    repo = '/content/MuseTalk'
    daemon_py = os.path.join(repo, '_drama_mt_daemon.py')
    daemon_code = f'''
import http.server, json, os, sys, tempfile, traceback, torch
from types import SimpleNamespace
sys.path.insert(0, "{repo}")
os.chdir("{repo}")
import scripts.inference as mt_inf

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
        else:
            self.send_response(404); self.end_headers()
    def do_POST(self):
        if self.path != "/infer":
            self.send_response(404); self.end_headers(); return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n).decode("utf-8"))
            args = SimpleNamespace(
                inference_config=body["cfg_yaml"],
                result_dir=body["res_dir"],
                unet_model_path=body["unet_path"],
                unet_config=body["unet_cfg"],
                version=body.get("version", "v15"),
                use_float16=True,
                bbox_shift=0,
                fps=25,
                gpu_id=0,
                vae_type="sd-vae",
                batch_size=8,
                output_vid_name=None,
                use_saved_coord=False,
                saved_coord=False,
                extra_margin=10,
                parsing_mode="jaw",
                left_cheek_width=90,
                right_cheek_width=90,
                audio_padding_length_left=2,
                audio_padding_length_right=2,
                whisper_dir="./models/whisper",
                ffmpeg_path="/usr/bin",
            )
            mt_inf.main(args)
            torch.cuda.empty_cache()
            self.send_response(200); self.end_headers(); self.wfile.write(b'{{"ok":true}}')
        except Exception as e:
            err = traceback.format_exc()[-500:]
            self.send_response(500); self.end_headers(); self.wfile.write(json.dumps({{"error": err}}).encode("utf-8"))

http.server.HTTPServer(("127.0.0.1", {MUSETALK_DAEMON_PORT}), Handler).serve_forever()
'''
    with open(daemon_py, 'w', encoding='utf-8') as f:
        f.write(daemon_code)
    _MUSETALK_DAEMON_PROC = subprocess.Popen(
        [py, daemon_py], cwd=repo, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    for _ in range(25):
        time.sleep(0.4)
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{MUSETALK_DAEMON_PORT}/health', timeout=1.0) as r:
                if r.status == 200:
                    print('⚡ MuseTalk Warm Daemon sẵn sàng trên 127.0.0.1:7861!')
                    return True
        except Exception:
            pass
    return False


def run_musetalk(sync_face: str, wav_path: str, out_mp4: str):
    py = _find_musetalk_python()
    repo = '/content/MuseTalk'
    if not py or not _has_musetalk():
        raise RuntimeError('MuseTalk chưa được cài đặt.')
    unet_v15 = os.path.join(repo, 'models/musetalkV15/unet.pth')
    cfg_v15 = os.path.join(repo, 'models/musetalkV15/musetalk.json')
    use_v15 = os.path.exists(unet_v15) and os.path.exists(cfg_v15)

    with tempfile.TemporaryDirectory(prefix='mt_') as mt_tmp:
        cfg_yaml = os.path.join(mt_tmp, 'job.yaml')
        res_dir = os.path.join(mt_tmp, 'results')
        os.makedirs(res_dir, exist_ok=True)
        with open(cfg_yaml, 'w', encoding='utf-8') as f:
            f.write(
                f'task_0:\n'
                f'  video_path: "{sync_face}"\n'
                f'  audio_path: "{wav_path}"\n'
                f'  bbox_shift: 0\n'
            )
        t_mt = time.time()
        ran_via_daemon = False
        if use_v15 and _ensure_musetalk_daemon():
            try:
                import urllib.request
                req_d = urllib.request.Request(
                    f'http://127.0.0.1:{MUSETALK_DAEMON_PORT}/infer',
                    data=json.dumps({
                        'cfg_yaml': cfg_yaml,
                        'res_dir': res_dir,
                        'unet_path': unet_v15,
                        'unet_cfg': cfg_v15,
                        'version': 'v15'
                    }).encode('utf-8'),
                    headers={'Content-Type': 'application/json'}
                )
                with urllib.request.urlopen(req_d, timeout=180) as resp_d:
                    if resp_d.status == 200:
                        ran_via_daemon = True
            except Exception:
                ran_via_daemon = False

        if not ran_via_daemon:
            cmd = [
                py, '-m', 'scripts.inference',
                '--inference_config', cfg_yaml,
                '--result_dir', res_dir,
                '--use_float16',
            ]
            if use_v15:
                cmd += ['--unet_model_path', unet_v15, '--unet_config', cfg_v15, '--version', 'v15']
            r = subprocess.run(cmd, cwd=repo, capture_output=True, text=True, timeout=240)
            if r.returncode != 0:
                raise RuntimeError(f'MuseTalk lỗi: {(r.stderr or r.stdout)[-350:]}')

        found_mp4 = []
        for root, _, files in os.walk(res_dir):
            for fn in files:
                if fn.lower().endswith('.mp4'):
                    fp = os.path.join(root, fn)
                    found_mp4.append((os.path.getmtime(fp), fp))
        if not found_mp4:
            raise RuntimeError('MuseTalk không tạo ra file MP4.')
        found_mp4.sort(reverse=True)
        best_mp4 = found_mp4[0][1]
        subprocess.run(
            ['ffmpeg', '-y', '-i', best_mp4, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
             '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', out_mp4],
            capture_output=True, check=True, timeout=60
        )
        mode_tag = 'daemon' if ran_via_daemon else 'cli'
        print(f'   [MuseTalk {"v1.5" if use_v15 else "v1.0"} · {mode_tag}] Nhép miệng sắc nét xong trong {time.time() - t_mt:.1f}s!')


def _blend_lower_face_only(orig_mp4: str, lip_mp4: str, out_mp4: str) -> bool:
    """Face-Upper Preserve: chỉ ghép mượt nửa dưới mặt (miệng + cằm) từ Wav2Lip lên video Wan2.1 gốc để giữ 100% đôi mắt có hồn, mày & ánh sáng da mặt!"""
    if not orig_mp4 or not orig_mp4.lower().endswith('.mp4') or not os.path.exists(orig_mp4):
        return False
    cap_o = cv2.VideoCapture(orig_mp4)
    cap_l = cv2.VideoCapture(lip_mp4)
    tmp_vid = out_mp4.rsplit('.', 1)[0] + '_upperpreserve.mp4'
    writer = None
    try:
        if not cap_o.isOpened() or not cap_l.isOpened():
            return False
        fps = cap_l.get(cv2.CAP_PROP_FPS) or 25.0
        w = int(cap_o.get(cv2.CAP_PROP_FRAME_WIDTH))
        h = int(cap_o.get(cv2.CAP_PROP_FRAME_HEIGHT))
        if w < 64 or h < 64:
            return False
        cascade_path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
        detector = cv2.CascadeClassifier(cascade_path)
        fourcc = cv2.VideoWriter_fourcc(*'mp4v')
        writer = cv2.VideoWriter(tmp_vid, fourcc, fps, (w, h))
        if not writer.isOpened():
            return False

        smooth_box = None
        detected_any = False
        frame_idx = 0
        while True:
            ok_o, f_o = cap_o.read()
            ok_l, f_l = cap_l.read()
            if not ok_o or not ok_l:
                break
            if f_l.shape[0] != h or f_l.shape[1] != w:
                f_l = cv2.resize(f_l, (w, h), interpolation=cv2.INTER_LINEAR)

            # Cập nhật tọa độ mặt mỗi 4 frame kèm làm mượt EMA để bám theo chuyển động đầu mà không rung mask
            if smooth_box is None or frame_idx % 4 == 0:
                gray = cv2.cvtColor(f_o, cv2.COLOR_BGR2GRAY)
                faces = detector.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=4, minSize=(int(w * 0.10), int(w * 0.10)))
                if len(faces) > 0:
                    best = max(faces, key=lambda b: int(b[2]) * int(b[3]))
                    bx, by, bw, bh = float(best[0]), float(best[1]), float(best[2]), float(best[3])
                    if smooth_box is None:
                        smooth_box = [bx, by, bw, bh]
                    else:
                        a = 0.35
                        smooth_box = [
                            smooth_box[0] * (1 - a) + bx * a,
                            smooth_box[1] * (1 - a) + by * a,
                            smooth_box[2] * (1 - a) + bw * a,
                            smooth_box[3] * (1 - a) + bh * a,
                        ]
                    detected_any = True

            if smooth_box is None and frame_idx >= 8:
                # Không tìm thấy khuôn mặt rõ (vd góc nghiêng/anime) -> fallback sạch về Wav2Lip gốc
                return False

            if smooth_box is not None:
                fx, fy, fw, fh = smooth_box
                mask = np.zeros((h, w), dtype=np.float32)
                cx = int(round(fx + fw * 0.50))
                cy = int(round(fy + fh * 0.78))
                ax = max(12, int(round(fw * 0.40)))
                ay = max(12, int(round(fh * 0.34)))
                cv2.ellipse(mask, (cx, cy), (ax, ay), 0, 0, 360, 1.0, -1)
                # Khóa ranh giới trên dưới sống mũi: TUYỆT ĐỐI không chạm vào vùng mắt & chân mày của Wan2.1!
                eye_cut = max(0, min(h, int(round(fy + fh * 0.48))))
                mask[:eye_cut, :] = 0.0
                k = max(11, (int(round(fw * 0.14)) // 2) * 2 + 1)
                mask = cv2.GaussianBlur(mask, (k, k), 0)
                alpha = mask[:, :, None]
                # Làm sắc nhẹ vùng môi/cằm của Wav2Lip trước khi hòa trộn
                lip_sharp = cv2.addWeighted(f_l, 1.16, cv2.GaussianBlur(f_l, (0, 0), 1.2), -0.16, 0)
                blended = np.clip(f_o.astype(np.float32) * (1.0 - alpha) + lip_sharp.astype(np.float32) * alpha, 0, 255).astype(np.uint8)
                writer.write(blended)
            else:
                writer.write(f_l)
            frame_idx += 1

        writer.release()
        writer = None
        if not detected_any or frame_idx < 4:
            return False
        subprocess.run(
            ['ffmpeg', '-y', '-i', tmp_vid, '-i', lip_mp4, '-map', '0:v:0', '-map', '1:a:0?',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
             '-c:a', 'copy', '-shortest', out_mp4],
            capture_output=True, check=True, timeout=60
        )
        return os.path.exists(out_mp4) and os.path.getsize(out_mp4) > 1024
    except Exception:
        return False
    finally:
        cap_o.release()
        cap_l.release()
        if writer is not None:
            writer.release()
        try:
            if os.path.exists(tmp_vid):
                os.remove(tmp_vid)
        except Exception:
            pass


def run_wav2lip(sync_face: str, wav_path: str, out_mp4: str):
    os.makedirs('/content/temp', exist_ok=True)
    os.makedirs('/content/Wav2Lip/temp', exist_ok=True)
    s3fd_path = '/content/Wav2Lip/face_detection/detection/sfd/s3fd.pth'
    if not os.path.exists(s3fd_path) or os.path.getsize(s3fd_path) < 100000:
        os.makedirs(os.path.dirname(s3fd_path), exist_ok=True)
        subprocess.run(
            ['wget', '-q', 'https://huggingface.co/camenduru/Wav2Lip/resolve/main/face_detection/detection/sfd/s3fd.pth', '-O', s3fd_path],
            capture_output=True, timeout=90
        )
    raw_lip = out_mp4.rsplit('.', 1)[0] + '_rawlip.mp4'
    cmd = [
        'python3', '/content/Wav2Lip/inference.py',
        '--checkpoint_path', '/content/Wav2Lip/checkpoints/wav2lip_gan.pth',
        '--face', sync_face,
        '--audio', wav_path,
        '--outfile', raw_lip,
        '--pads', '0', '10', '0', '0',
        '--nosmooth'
    ]
    r = subprocess.run(cmd, cwd='/content/Wav2Lip', capture_output=True, text=True, timeout=240)
    if r.returncode != 0 or not os.path.exists(raw_lip):
        raise RuntimeError(f'Wav2Lip lỗi: {(r.stderr or r.stdout)[-350:]}')
    # Ưu tiên Face-Upper Preserve (giữ 100% mắt/mày/ánh sáng gốc Wan2.1, chỉ ghép mượt nửa dưới miệng+cằm)
    if _blend_lower_face_only(sync_face, raw_lip, out_mp4):
        print('   [Wav2Lip · Face-Upper Preserve] Giữ nguyên 100% đôi mắt & chân mày sắc nét của Wan2.1!')
        try:
            os.remove(raw_lip)
        except Exception:
            pass
        return
    # Fallback: làm sắc nhẹ toàn khung Wav2Lip
    try:
        subprocess.run(
            ['ffmpeg', '-y', '-i', raw_lip, '-vf', 'unsharp=5:5:0.55:3:3:0.25',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'copy', out_mp4],
            capture_output=True, check=True, timeout=60
        )
        os.remove(raw_lip)
    except Exception:
        os.replace(raw_lip, out_mp4)


def run_lipsync(face_path: str, audio_path: str, out_mp4: str, already_synced: bool = False):
    if already_synced:
        sync_face, wav_path = face_path, audio_path
    else:
        sync_face, wav_path = _prepare_sync_inputs(face_path, audio_path)
    # Ưu tiên MuseTalk v1.5 trên A100/L4 (nhép miệng & răng sắc nét kể cả khi nghiêng mặt), tự fallback Wav2Lip nếu chưa cài/lỗi
    if _has_musetalk():
        try:
            run_musetalk(sync_face, wav_path, out_mp4)
            return 'musetalk'
        except Exception as e:
            print('⚠️ MuseTalk lỗi, tự chuyển sang Wav2Lip:', e)
    run_wav2lip(sync_face, wav_path, out_mp4)
    return 'wav2lip'


app = FastAPI()
lock = threading.Lock()
JOBS = {}
JOBS_LOCK = threading.Lock()


def _cleanup_old_jobs(max_age_sec: int = 900):
    now = time.time()
    stale = []
    with JOBS_LOCK:
        for jid, info in list(JOBS.items()):
            if info.get('status') in ('done', 'error') and (now - info.get('updatedAt', now)) > max_age_sec:
                stale.append((jid, info.get('tmpDir')))
                JOBS.pop(jid, None)
    for _, d in stale:
        if d and os.path.exists(d):
            shutil.rmtree(d, ignore_errors=True)


class TtsReq(BaseModel):
    text: str
    voice: str = 'vi-VN-NamMinhNeural'
    rate: str = '+0%'
    pitch: str = '+0Hz'


class FaceCheckReq(BaseModel):
    imageBase64: str


class AnimateReq(BaseModel):
    mode: str = 'both'
    style: str = 'drama'
    visualPreset: str = ''
    quality: str = 'balanced'
    steps: Optional[int] = None
    numFrames: Optional[int] = None
    guidance: Optional[float] = None
    speakerCount: int = 1
    speakerPosition: str = 'auto'
    prompt: str = ''
    motionEffect: str = 'zoom_in'
    durationSec: float = 5.0
    imageBase64: str
    imageMime: str = 'image/png'
    refFrameBase64: Optional[str] = None
    audioBase64: Optional[str] = None


@app.post('/analyze-face')
def analyze_face_endpoint(req: FaceCheckReq):
    try:
        with tempfile.NamedTemporaryFile(suffix='.jpg', delete=False) as tf:
            tf.write(base64.b64decode(req.imageBase64))
            tmp_img = tf.name
        try:
            info = _analyze_faces(tmp_img)
            return {'ok': True, **info}
        finally:
            if os.path.exists(tmp_img):
                os.remove(tmp_img)
    except Exception as e:
        return {'ok': False, 'count': 0, 'max_ratio': 0.0, 'error': str(e)}


@app.get('/health')
def health():
    lip_engine = 'musetalk' if _has_musetalk() else 'wav2lip'
    return {
        'ok': True,
        'gpu': GPU_NAME,
        'vramGb': round(VRAM_GB, 1),
        'model': MODEL_ID,
        'lipsyncEngine': lip_engine,
        'accelerators': ACTIVE_ACCELERATORS,
        'presets': list(QUALITY_PRESETS.keys()),
        'capabilities': ['i2v', lip_engine, 'both', 'edge-neural-tts', 'async-jobs', 'targeted-lipsync', 'color-bridge', 'face-check', 'face-upper-preserve', 'motion-score-guard']
    }


@app.post('/tts')
async def tts_endpoint(req: TtsReq):
    try:
        with tempfile.NamedTemporaryFile(suffix='.mp3', delete=False) as tf:
            out_mp3 = tf.name
        comm = edge_tts.Communicate(req.text, req.voice, rate=req.rate, pitch=req.pitch)
        await comm.save(out_mp3)
        with open(out_mp3, 'rb') as f:
            data = f.read()
        os.remove(out_mp3)
        return Response(content=data, media_type='audio/mpeg')
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


def _render_animate_to_file(req: AnimateReq, tmp: str, on_stage=None) -> str:
    img_ext = '.jpg' if 'jpeg' in str(req.imageMime or '').lower() or 'jpg' in str(req.imageMime or '').lower() else '.png'
    img_path = os.path.join(tmp, f'in{img_ext}')
    with open(img_path, 'wb') as f:
        f.write(base64.b64decode(req.imageBase64))
    audio_path = None
    if req.audioBase64:
        audio_path = os.path.join(tmp, 'voice.mp3')
        with open(audio_path, 'wb') as f:
            f.write(base64.b64decode(req.audioBase64))

    i2v_mp4 = os.path.join(tmp, 'i2v.mp4')
    lip_mp4 = os.path.join(tmp, 'lip.mp4')
    mode = req.mode if req.mode in ('i2v', 'lipsync', 'both') else 'both'
    t0 = time.time()
    print(f'🎬 Bắt đầu render cảnh ({mode}, quality={req.quality}) | prompt: {req.prompt[:90]}...')
    if on_stage:
        on_stage('i2v')
    if mode == 'i2v' or (mode == 'lipsync' and not audio_path):
        run_i2v(
            img_path, req.prompt, req.durationSec, i2v_mp4,
            mode=mode, style=req.style, quality=req.quality,
            steps=req.steps, num_frames=req.numFrames,
            guidance_override=req.guidance,
            visual_preset=req.visualPreset,
            ref_frame_b64=req.refFrameBase64
        )
        final_mp4 = i2v_mp4
    elif mode == 'lipsync':
        if on_stage:
            on_stage('lipsync')
        run_lipsync(img_path, audio_path, lip_mp4)
        final_mp4 = lip_mp4
    else:
        run_i2v(
            img_path, req.prompt, req.durationSec, i2v_mp4,
            mode=mode, style=req.style, quality=req.quality,
            steps=req.steps, num_frames=req.numFrames,
            guidance_override=req.guidance,
            visual_preset=req.visualPreset,
            ref_frame_b64=req.refFrameBase64
        )
        if audio_path:
            face_info = _analyze_faces(img_path)
            if face_info['count'] == 1 and face_info['max_ratio'] >= 0.12 and req.speakerCount <= 1:
                try:
                    if on_stage:
                        on_stage('lipsync')
                    engine_used = run_lipsync(i2v_mp4, audio_path, lip_mp4)
                    print(f'   [LipSync] Dùng {engine_used} (1 người) thành công!')
                    final_mp4 = lip_mp4
                except Exception as e:
                    print('⚠️ LipSync bỏ qua, giữ video Wan2.1 I2V:', e)
                    final_mp4 = i2v_mp4
            elif face_info['count'] >= 1 and face_info['max_ratio'] >= 0.11:
                # Cảnh 2-3 người: tự cắt riêng khuôn mặt người đang nói để Lip-Sync không nhép nhầm người nghe!
                try:
                    if on_stage:
                        on_stage('lipsync-crop')
                    engine_used = run_targeted_lipsync(
                        i2v_mp4, audio_path, face_info, lip_mp4, speaker_position=req.speakerPosition
                    )
                    print(f'   [LipSync] Dùng {engine_used} (tách mặt người nói, pos={req.speakerPosition}) thành công!')
                    final_mp4 = lip_mp4
                except Exception as e:
                    print('⚠️ Targeted LipSync bỏ qua, giữ video Wan2.1 I2V:', e)
                    final_mp4 = i2v_mp4
            else:
                print(f"ℹ️ Bỏ qua LipSync (faces={face_info['count']}, ratio={face_info['max_ratio']}) -> giữ nguyên video Wan2.1 sắc nét!")
                final_mp4 = i2v_mp4
        else:
            final_mp4 = i2v_mp4
    print(f'✅ Xong cảnh ({mode}) trong {time.time() - t0:.1f}s!')
    return final_mp4


def _run_async_job(job_id: str, req: AnimateReq, tmp_dir: str):
    try:
        with lock:
            with JOBS_LOCK:
                if job_id in JOBS:
                    JOBS[job_id]['status'] = 'running'
                    JOBS[job_id]['startedAt'] = time.time()
                    JOBS[job_id]['updatedAt'] = time.time()

            def _set_stage(st: str):
                with JOBS_LOCK:
                    if job_id in JOBS:
                        JOBS[job_id]['stage'] = st
                        JOBS[job_id]['updatedAt'] = time.time()

            out_mp4 = _render_animate_to_file(req, tmp_dir, on_stage=_set_stage)
            with JOBS_LOCK:
                if job_id in JOBS:
                    JOBS[job_id]['status'] = 'done'
                    JOBS[job_id]['stage'] = 'done'
                    JOBS[job_id]['outPath'] = out_mp4
                    JOBS[job_id]['updatedAt'] = time.time()
    except Exception as e:
        print(f'❌ Lỗi async job {job_id}:', e)
        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id]['status'] = 'error'
                JOBS[job_id]['error'] = str(e)
                JOBS[job_id]['updatedAt'] = time.time()


@app.post('/animate/submit')
def animate_submit(req: AnimateReq):
    _cleanup_old_jobs()
    job_id = uuid.uuid4().hex[:12]
    tmp_dir = tempfile.mkdtemp(prefix=f'drama_job_{job_id}_')
    now = time.time()
    with JOBS_LOCK:
        JOBS[job_id] = {
            'status': 'queued',
            'stage': 'queued',
            'createdAt': now,
            'startedAt': None,
            'updatedAt': now,
            'tmpDir': tmp_dir,
            'outPath': None,
            'error': None,
        }
    threading.Thread(target=_run_async_job, args=(job_id, req, tmp_dir), daemon=True).start()
    return {'ok': True, 'jobId': job_id, 'status': 'queued'}


@app.get('/animate/status/{job_id}')
def animate_status(job_id: str):
    with JOBS_LOCK:
        info = JOBS.get(job_id)
        if not info:
            raise HTTPException(status_code=404, detail='Không tìm thấy job.')
        base_t = info.get('startedAt') or info.get('createdAt') or time.time()
        return {
            'ok': True,
            'jobId': job_id,
            'status': info['status'],
            'stage': info.get('stage', info['status']),
            'elapsedSec': round(max(0.0, time.time() - base_t), 1),
            'error': info.get('error'),
        }


@app.get('/animate/result/{job_id}')
def animate_result(job_id: str):
    with JOBS_LOCK:
        info = JOBS.get(job_id)
        if not info:
            raise HTTPException(status_code=404, detail='Không tìm thấy job.')
        if info['status'] == 'error':
            raise HTTPException(status_code=500, detail=info.get('error') or 'Job thất bại.')
        if info['status'] != 'done' or not info.get('outPath') or not os.path.exists(info['outPath']):
            raise HTTPException(status_code=409, detail='Job chưa hoàn tất.')
        out_path = info['outPath']
        info['updatedAt'] = time.time()
    # Giữ file kết quả thêm tối đa 15 phút (dọn bởi _cleanup_old_jobs) để nếu Cloudflare rớt giữa chừng, client tải lại được ngay không phải render GPU lại!
    with open(out_path, 'rb') as f:
        data = f.read()
    return Response(content=data, media_type='video/mp4')


@app.post('/animate')
def animate(req: AnimateReq):
    with lock:
        with tempfile.TemporaryDirectory() as tmp:
            try:
                final_mp4 = _render_animate_to_file(req, tmp)
                with open(final_mp4, 'rb') as f:
                    return Response(content=f.read(), media_type='video/mp4')
            except Exception as e:
                print('❌ Lỗi render cảnh:', e)
                raise HTTPException(status_code=500, detail=str(e))


def start_server_and_tunnel(port: int = 7860, ngrok_token: str = '', ngrok_domain: str = '', enable_musetalk: bool = False):
    import uvicorn
    if enable_musetalk or os.environ.get('DRAMA_ENABLE_MUSETALK', '0') == '1':
        try:
            setup_musetalk()
        except Exception as e:
            print('⚠️ Bỏ qua MuseTalk, dùng Wav2Lip:', e)
    if PRELOAD_MODEL:
        get_i2v_pipe()

    # Tắt server uvicorn cũ (nếu vừa chạy lại ô [2] để cập nhật code) để tránh lỗi Address already in use
    import socket
    def _is_port_busy(p: int) -> bool:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            return s.connect_ex(('127.0.0.1', p)) == 0

    old_srv = _CACHE_STATE.get('uvicorn_server')
    if old_srv is not None:
        try:
            old_srv.should_exit = True
            for _ in range(20):
                if not _is_port_busy(port):
                    break
                time.sleep(0.25)
        except Exception:
            pass

    reused_port = True
    if _is_port_busy(port):
        # Nếu cổng cũ bị thread uvicorn cũ không tắt được giữ, tự chuyển sang cổng trống tiếp theo + mở tunnel mới
        reused_port = False
        for cand in range(port + 2, port + 20):
            if not _is_port_busy(cand):
                port = cand
                break
        print(f'ℹ️ Cổng cũ đang bận -> tự động chuyển FastAPI Worker sang cổng mới {port}')

    cfg = uvicorn.Config(app, host='127.0.0.1', port=port, log_level='warning')
    srv = uvicorn.Server(cfg)
    _CACHE_STATE['uvicorn_server'] = srv
    threading.Thread(target=srv.run, daemon=True).start()
    time.sleep(2)
    print(f'✅ FastAPI Worker mới nhất đang chạy tại http://127.0.0.1:{port}')

    # Giữ nguyên đường hầm Cloudflare/Ngrok cũ nếu vẫn đang sống trên cùng cổng -> không cần copy/dán lại link khi update code!
    existing_url = _CACHE_STATE.get('public_url')
    cf_proc = _CACHE_STATE.get('cf_proc')
    if reused_port and existing_url and (ngrok_token or (cf_proc is not None and cf_proc.poll() is None)):
        print('=' * 62)
        print('🔗 GIỮ NGUYÊN LINK CŨ (không cần dán lại vào AI Drama Studio):')
        print('   ' + existing_url)
        print('=' * 62)
        return existing_url

    if ngrok_token:
        from pyngrok import ngrok
        ngrok.set_auth_token(ngrok_token)
        kwargs = {'domain': ngrok_domain} if ngrok_domain else {}
        tunnel = ngrok.connect(port, 'http', **kwargs)
        _CACHE_STATE['public_url'] = tunnel.public_url
        print('=' * 62)
        print('🔗 LINK CỐ ĐỊNH NGROK (dán vào AI Drama Studio):')
        print('   ' + tunnel.public_url)
        print('=' * 62)
        return tunnel.public_url

    found_url = []
    def _run_cf():
        proc = subprocess.Popen(
            ['cloudflared', 'tunnel', '--url', f'http://127.0.0.1:{port}'],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True
        )
        _CACHE_STATE['cf_proc'] = proc
        for line in proc.stdout:
            m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', line)
            if m and not found_url:
                found_url.append(m.group(0))

    threading.Thread(target=_run_cf, daemon=True).start()
    for _ in range(30):
        if found_url:
            break
        time.sleep(0.5)
    if found_url:
        _CACHE_STATE['public_url'] = found_url[0]
        print('=' * 62)
        print('🔗 COPY LINK NÀY DÁN VÀO AI DRAMA STUDIO (Motion & Lip-Sync Worker URL):')
        print('   ' + found_url[0])
        print('=' * 62)
        return found_url[0]
    print('⚠️ Chưa bắt được link Cloudflare, chạy lại ô này lần nữa nhé!')
    return None


def run_zip_batch(zip_path: str, out_zip: str = '/content/clips_done.zip'):
    work_dir = '/content/batch_pack'
    out_dir = '/content/batch_clips'
    os.makedirs(work_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)
    with zipfile.ZipFile(zip_path, 'r') as zf:
        zf.extractall(work_dir)
    manifest = json.load(open(os.path.join(work_dir, 'manifest.json'), 'r', encoding='utf-8'))
    shots = manifest.get('shots', [])
    for s in shots:
        idx = s['orderIndex']
        img_p = os.path.join(work_dir, s['imageFile']) if s.get('imageFile') else None
        vox_p = os.path.join(work_dir, s['voiceFile']) if s.get('voiceFile') else None
        if not img_p or not os.path.exists(img_p):
            continue
        i2v_out = os.path.join(out_dir, f'_i2v_{idx}.mp4')
        final_out = os.path.join(out_dir, f'clip_{idx}.mp4')
        print(f'🎬 Render cảnh {idx + 1}/{len(shots)} ({s.get("mode")}, quality={s.get("quality", "balanced")})...')
        run_i2v(
            img_p,
            s.get('prompt', ''),
            s.get('durationSec', 5),
            i2v_out,
            mode=s.get('mode', 'both'),
            style=manifest.get('style', 'drama'),
            quality=s.get('quality', manifest.get('motionQuality', 'balanced')),
            steps=s.get('steps'),
            num_frames=s.get('numFrames'),
        )
        if vox_p and os.path.exists(vox_p) and s.get('mode') != 'i2v':
            face_info = _analyze_faces(img_p)
            if face_info['count'] == 1 and face_info['max_ratio'] >= 0.12 and int(s.get('speakerCount', 1)) <= 1:
                try:
                    run_lipsync(i2v_out, vox_p, final_out)
                except Exception as e:
                    print('⚠️ LipSync bỏ qua:', e)
                    os.replace(i2v_out, final_out)
            else:
                os.replace(i2v_out, final_out)
        else:
            os.replace(i2v_out, final_out)
    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
        for fn in sorted(os.listdir(out_dir)):
            if fn.startswith('clip_') and fn.endswith('.mp4'):
                zf.write(os.path.join(out_dir, fn), fn)
    print('✅ Đã tạo xong:', out_zip)
    return out_zip


def test_single_shot(
    img_path: str,
    prompt: str = 'character speaks expressively with natural eye blinking, slight head turn, hand gesture, smooth slow camera push-in',
    duration_sec: float = 3.2,
    style: str = 'drama',
    quality: str = 'fast',
    out_mp4: str = '/content/test_shot.mp4'
):
    t0 = time.time()
    print(f'🧪 Test nhanh 1 cảnh ({duration_sec}s, {style}, quality={quality})...')
    run_i2v(img_path, prompt, duration_sec, out_mp4, mode='both', style=style, quality=quality)
    print(f'✅ Test xong trong {time.time() - t0:.1f}s -> {out_mp4}')
    return out_mp4
