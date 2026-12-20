"""
AI Drama Studio — Cloud Worker Pro (Wan2.1-I2V-14B + MuseTalk v1.5 / Wav2Lip + Edge Neural TTS)
Chạy trên Google Colab (GPU A100 / L4). Tự cập nhật từ GitHub qua lipsync_server.ipynb.
"""

import gc
import json
import os
import re
import subprocess
import tempfile
import threading
import time
import zipfile
import base64
from typing import Optional

os.environ['USE_TF'] = '0'
os.environ['TRANSFORMERS_NO_TF'] = '1'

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

i2v_pipe = None


def get_i2v_pipe():
    global i2v_pipe
    if i2v_pipe is None:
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
            i2v_pipe.enable_model_cpu_offload()
        # Tăng tốc suy luận Wan2.1 nếu phiên bản diffusers hỗ trợ FirstBlockCache (1.4x-1.8x)
        try:
            from diffusers.hooks import apply_first_block_cache, FirstBlockCacheConfig
            apply_first_block_cache(i2v_pipe.transformer, FirstBlockCacheConfig(threshold=0.08))
            print('⚡ Đã bật FirstBlockCache cho Wan2.1 (tăng tốc ~1.5x)!')
        except Exception:
            pass
        print('✅ Đã nạp Wan2.1-I2V-14B (UniPC flow_shift=5.0 + Flash SDPA) sẵn sàng!')
    return i2v_pipe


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
):
    pipe = get_i2v_pipe()
    img = Image.open(img_path).convert('RGB')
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
    guidance = 5.5 if is_action else 4.6
    neg = (
        'static image, frozen, still frame, stiff mannequin, dead eyes, blurry face, distorted face, '
        'warped eyes, deformed hands, extra limbs, low quality, flickering, watermark, text, subtitles'
    )
    t_i2v = time.time()
    print(f'   [Wan2.1] {width}x{height} · {nf} frames · {st} steps · quality={quality} · cfg={guidance}')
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
    export_to_video(frames, raw_16fps, fps=fps)
    print(f'   [Wan2.1] Xong I2V trong {time.time() - t_i2v:.1f}s -> nội suy 30fps...')
    # Nội suy mượt từ 16fps lên 30fps (motion-blended framerate) để chuyển động hành động & chớp mắt không bị giật
    try:
        subprocess.run(
            ['ffmpeg', '-y', '-i', raw_16fps, '-vf', 'framerate=fps=30:interp_start=0:interp_end=255:scene=100',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', out_mp4],
            capture_output=True, check=True, timeout=60
        )
        os.remove(raw_16fps)
    except Exception:
        os.replace(raw_16fps, out_mp4)
    gc.collect()
    torch.cuda.empty_cache()


def _analyze_faces(img_path: str):
    """Đếm số khuôn mặt rõ trong ảnh để tránh Wav2Lip nhép nhầm người hoặc mờ mặt ở cảnh xa."""
    try:
        img = cv2.imread(img_path)
        if img is None:
            return {'count': 0, 'max_ratio': 0.0}
        h, w = img.shape[:2]
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        cascade_path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
        detector = cv2.CascadeClassifier(cascade_path)
        faces = detector.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=(int(w * 0.08), int(w * 0.08)))
        if len(faces) == 0:
            return {'count': 0, 'max_ratio': 0.0}
        max_ratio = max(fw / float(w) for (_, _, fw, _) in faces)
        return {'count': int(len(faces)), 'max_ratio': round(max_ratio, 3)}
    except Exception:
        return {'count': 1, 'max_ratio': 0.2}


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
  conda create -n musetalk python=3.10 -y -q
fi
MT_PY="$HOME/miniconda/envs/musetalk/bin/python"
MT_PIP="$HOME/miniconda/envs/musetalk/bin/pip"
MT_MIM="$HOME/miniconda/envs/musetalk/bin/mim"
if [ ! -d "/content/MuseTalk" ]; then
  git clone -q https://github.com/TMElyralab/MuseTalk.git /content/MuseTalk
fi
cd /content/MuseTalk
if ! $MT_PY -c "import torch, mmcv, mmdet, mmpose" 2>/dev/null; then
  $MT_PIP -q install torch==2.0.1 torchvision==0.15.2 torchaudio==2.0.2 --index-url https://download.pytorch.org/whl/cu118
  $MT_PIP -q install -r requirements.txt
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
    r = subprocess.run(['bash', '-c', script])
    ok = r.returncode == 0 and _has_musetalk()
    print('✅ MuseTalk v1.5 sẵn sàng (nhép miệng nét căng)!' if ok else '⚠️ Chưa cài xong MuseTalk -> tự dùng Wav2Lip thay thế.')
    return ok


def _prepare_sync_inputs(face_path: str, audio_path: str):
    wav_path = audio_path.rsplit('.', 1)[0] + '_16k.wav'
    subprocess.run(['ffmpeg', '-y', '-i', audio_path, '-ar', '16000', '-ac', '1', wav_path], capture_output=True, check=True)
    sync_face = face_path
    if face_path.lower().endswith('.mp4'):
        v_dur = _probe_dur(face_path)
        a_dur = _probe_dur(wav_path)
        if v_dur > 0.3 and a_dur > v_dur + 0.08:
            sync_face = face_path.rsplit('.', 1)[0] + '_synced.mp4'
            stretch = min(1.38, a_dur / v_dur)
            vf = [f'setpts={stretch:.4f}*PTS']
            if v_dur * stretch < a_dur:
                vf.append(f'tpad=stop_mode=clone:stop_duration={(a_dur - v_dur * stretch + 0.12):.3f}')
            vf.append('fps=25')
            subprocess.run(
                ['ffmpeg', '-y', '-i', face_path, '-vf', ','.join(vf), '-t', f'{a_dur + 0.08:.3f}',
                 '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-an', sync_face],
                capture_output=True, check=True
            )
    return sync_face, wav_path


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
        cmd = [
            py, '-m', 'scripts.inference',
            '--inference_config', cfg_yaml,
            '--result_dir', res_dir,
            '--use_float16',
        ]
        if use_v15:
            cmd += ['--unet_model_path', unet_v15, '--unet_config', cfg_v15, '--version', 'v15']
        t_mt = time.time()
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
        print(f'   [MuseTalk {"v1.5" if use_v15 else "v1.0"}] Nhép miệng sắc nét xong trong {time.time() - t_mt:.1f}s!')


def run_wav2lip(sync_face: str, wav_path: str, out_mp4: str):
    os.makedirs('/content/temp', exist_ok=True)
    os.makedirs('/content/Wav2Lip/temp', exist_ok=True)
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
    # Làm sắc nhẹ vùng miệng/cằm sau Wav2Lip để giảm hiện tượng mờ cằm
    try:
        subprocess.run(
            ['ffmpeg', '-y', '-i', raw_lip, '-vf', 'unsharp=5:5:0.55:3:3:0.25',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'copy', out_mp4],
            capture_output=True, check=True, timeout=60
        )
        os.remove(raw_lip)
    except Exception:
        os.replace(raw_lip, out_mp4)


def run_lipsync(face_path: str, audio_path: str, out_mp4: str):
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


class TtsReq(BaseModel):
    text: str
    voice: str = 'vi-VN-NamMinhNeural'
    rate: str = '+0%'
    pitch: str = '+0Hz'


class AnimateReq(BaseModel):
    mode: str = 'both'
    style: str = 'drama'
    quality: str = 'balanced'
    steps: Optional[int] = None
    numFrames: Optional[int] = None
    speakerCount: int = 1
    prompt: str = ''
    motionEffect: str = 'zoom_in'
    durationSec: float = 5.0
    imageBase64: str
    imageMime: str = 'image/png'
    audioBase64: Optional[str] = None


@app.get('/health')
def health():
    lip_engine = 'musetalk' if _has_musetalk() else 'wav2lip'
    return {
        'ok': True,
        'gpu': GPU_NAME,
        'vramGb': round(VRAM_GB, 1),
        'model': MODEL_ID,
        'lipsyncEngine': lip_engine,
        'presets': list(QUALITY_PRESETS.keys()),
        'capabilities': ['i2v', lip_engine, 'both', 'edge-neural-tts']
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


@app.post('/animate')
def animate(req: AnimateReq):
    with lock:
        with tempfile.TemporaryDirectory() as tmp:
            img_path = os.path.join(tmp, 'in.png')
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
            print(f'🎬 Bắt đầu render cảnh ({mode}) | prompt: {req.prompt[:90]}...')
            try:
                if mode == 'i2v' or (mode == 'lipsync' and not audio_path):
                    run_i2v(
                        img_path, req.prompt, req.durationSec, i2v_mp4,
                        mode=mode, style=req.style, quality=req.quality,
                        steps=req.steps, num_frames=req.numFrames
                    )
                    final_mp4 = i2v_mp4
                elif mode == 'lipsync':
                    run_lipsync(img_path, audio_path, lip_mp4)
                    final_mp4 = lip_mp4
                else:
                    run_i2v(
                        img_path, req.prompt, req.durationSec, i2v_mp4,
                        mode=mode, style=req.style, quality=req.quality,
                        steps=req.steps, num_frames=req.numFrames
                    )
                    if audio_path:
                        face_info = _analyze_faces(img_path)
                        # Chỉ chạy lip-sync khi có ĐÚNG 1 khuôn mặt rõ (tránh nhép nhầm người nghe hoặc mờ mặt ở cảnh xa)
                        if face_info['count'] == 1 and face_info['max_ratio'] >= 0.12 and req.speakerCount <= 1:
                            try:
                                engine_used = run_lipsync(i2v_mp4, audio_path, lip_mp4)
                                print(f'   [LipSync] Dùng {engine_used} thành công!')
                                final_mp4 = lip_mp4
                            except Exception as e:
                                print('⚠️ LipSync bỏ qua, giữ video Wan2.1 I2V:', e)
                                final_mp4 = i2v_mp4
                        else:
                            print(f"ℹ️ Bỏ qua LipSync (faces={face_info['count']}, ratio={face_info['max_ratio']}, speakers={req.speakerCount}) -> giữ nguyên video Wan2.1 sắc nét!")
                            final_mp4 = i2v_mp4
                    else:
                        final_mp4 = i2v_mp4
                print(f'✅ Xong cảnh ({mode}) trong {time.time() - t0:.1f}s!')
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
    threading.Thread(
        target=lambda: uvicorn.run(app, host='127.0.0.1', port=port, log_level='warning'),
        daemon=True
    ).start()
    time.sleep(2)
    print(f'✅ FastAPI Worker đang chạy tại http://127.0.0.1:{port}')

    if ngrok_token:
        from pyngrok import ngrok
        ngrok.set_auth_token(ngrok_token)
        kwargs = {'domain': ngrok_domain} if ngrok_domain else {}
        tunnel = ngrok.connect(port, 'http', **kwargs)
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
