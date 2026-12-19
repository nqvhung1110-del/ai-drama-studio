"""
AI Drama Studio — Cloud Worker Pro (Wan2.1-I2V-14B + Wav2Lip + Edge Neural TTS)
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
import torch
import edge_tts
from PIL import Image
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
        print('✅ Đã nạp Wan2.1-I2V-14B (UniPC flow_shift=5.0) sẵn sàng!')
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


def run_i2v(img_path: str, prompt: str, duration_sec: float, out_mp4: str, mode: str = 'both', style: str = 'drama'):
    pipe = get_i2v_pipe()
    img = Image.open(img_path).convert('RGB')
    # Trên A100-80GB nâng độ phân giải lên 544x960 nét hơn ~30%; L4 giữ 480x832
    max_area = (544 * 960) if VRAM_GB >= 45 else (480 * 832)
    aspect = img.height / img.width
    mod = pipe.vae_scale_factor_spatial * pipe.transformer.config.patch_size[1]
    height = int(round(np.sqrt(max_area * aspect) // mod * mod))
    width = int(round(np.sqrt(max_area / aspect) // mod * mod))
    img = img.resize((width, height), Image.LANCZOS)
    fps = 16
    raw_frames = max(49, min(81, int(round(duration_sec * fps))))
    num_frames = ((raw_frames - 1) // 4) * 4 + 1
    is_action = (style == 'action') or (mode == 'i2v')
    steps = 32 if VRAM_GB >= 45 else 28
    guidance = 5.5 if is_action else 4.6
    neg = (
        'static image, frozen, still frame, stiff mannequin, dead eyes, blurry face, distorted face, '
        'warped eyes, deformed hands, extra limbs, low quality, flickering, watermark, text, subtitles'
    )
    raw_16fps = out_mp4.rsplit('.', 1)[0] + '_16fps.mp4'
    with torch.inference_mode():
        frames = pipe(
            image=img,
            prompt=prompt,
            negative_prompt=neg,
            width=width,
            height=height,
            num_frames=num_frames,
            num_inference_steps=steps,
            guidance_scale=guidance,
        ).frames[0]
    export_to_video(frames, raw_16fps, fps=fps)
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


def run_lipsync(face_path: str, audio_path: str, out_mp4: str):
    os.makedirs('/content/temp', exist_ok=True)
    os.makedirs('/content/Wav2Lip/temp', exist_ok=True)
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
    cmd = [
        'python3', '/content/Wav2Lip/inference.py',
        '--checkpoint_path', '/content/Wav2Lip/checkpoints/wav2lip_gan.pth',
        '--face', sync_face,
        '--audio', wav_path,
        '--outfile', out_mp4,
        '--pads', '0', '10', '0', '0',
        '--nosmooth'
    ]
    r = subprocess.run(cmd, cwd='/content/Wav2Lip', capture_output=True, text=True, timeout=240)
    if r.returncode != 0 or not os.path.exists(out_mp4):
        raise RuntimeError(f'Wav2Lip lỗi: {(r.stderr or r.stdout)[-350:]}')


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
    prompt: str = ''
    motionEffect: str = 'zoom_in'
    durationSec: float = 5.0
    imageBase64: str
    imageMime: str = 'image/png'
    audioBase64: Optional[str] = None


@app.get('/health')
def health():
    return {
        'ok': True,
        'gpu': GPU_NAME,
        'vramGb': round(VRAM_GB, 1),
        'model': MODEL_ID,
        'capabilities': ['i2v', 'lipsync', 'both', 'edge-neural-tts']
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
                    run_i2v(img_path, req.prompt, req.durationSec, i2v_mp4, mode=mode, style=req.style)
                    final_mp4 = i2v_mp4
                elif mode == 'lipsync':
                    run_lipsync(img_path, audio_path, lip_mp4)
                    final_mp4 = lip_mp4
                else:
                    run_i2v(img_path, req.prompt, req.durationSec, i2v_mp4, mode=mode, style=req.style)
                    if audio_path:
                        try:
                            run_lipsync(i2v_mp4, audio_path, lip_mp4)
                            final_mp4 = lip_mp4
                        except Exception as e:
                            print('⚠️ Wav2Lip bỏ qua, giữ video Wan2.1 I2V:', e)
                            final_mp4 = i2v_mp4
                    else:
                        final_mp4 = i2v_mp4
                print(f'✅ Xong cảnh ({mode}) trong {time.time() - t0:.1f}s!')
                with open(final_mp4, 'rb') as f:
                    return Response(content=f.read(), media_type='video/mp4')
            except Exception as e:
                print('❌ Lỗi render cảnh:', e)
                raise HTTPException(status_code=500, detail=str(e))


def start_server_and_tunnel(port: int = 7860, ngrok_token: str = '', ngrok_domain: str = ''):
    import uvicorn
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
        print(f'🎬 Render cảnh {idx + 1}/{len(shots)} ({s.get("mode")})...')
        run_i2v(img_p, s.get('prompt', ''), s.get('durationSec', 5), i2v_out)
        if vox_p and os.path.exists(vox_p) and s.get('mode') != 'i2v':
            try:
                run_lipsync(i2v_out, vox_p, final_out)
            except Exception as e:
                print('⚠️ Wav2Lip bỏ qua:', e)
                os.replace(i2v_out, final_out)
        else:
            os.replace(i2v_out, final_out)
    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
        for fn in sorted(os.listdir(out_dir)):
            if fn.startswith('clip_') and fn.endswith('.mp4'):
                zf.write(os.path.join(out_dir, fn), fn)
    print('✅ Đã tạo xong:', out_zip)
    return out_zip
