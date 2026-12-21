#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
LocalAI Studio v10.5 — Local Bridge (Port 7861)
Features:
- GET  /health
- GET  /status/files (scans Lora & ControlNet folders on disk)
- POST /download & GET /download/status?id=... (async download with Civitai API key + auto refresh Forge)
- GET  /proxy-image?url=... (fetch web image bypassing CORS)
- POST /translate (full-sentence 0.3s Vi->En translation + SDXL prompt cleanup + RAM cache)
- GET  /ollama/status (check local Ollama at 127.0.0.1:11434)
- POST /ollama/chat (fast CPU/RAM proxy: num_gpu=0, num_ctx=1024, keep_alive=10m, JSON fallback)
Zero external dependencies (Python 3 standard library only).
"""
import base64
import json
import mimetypes
import os
import re
import threading
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = 7861
FORGE_URL = "http://127.0.0.1:7860"
OLLAMA_URL = "http://127.0.0.1:11434"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LORA_DIR = os.path.join(BASE_DIR, "webui", "models", "Lora")
CN_DIR = os.path.join(BASE_DIR, "webui", "models", "ControlNet")

if not os.path.isdir(os.path.join(BASE_DIR, "webui")) and os.path.isdir(r"D:\Forge\webui"):
    LORA_DIR = r"D:\Forge\webui\models\Lora"
    CN_DIR = r"D:\Forge\webui\models\ControlNet"

os.makedirs(LORA_DIR, exist_ok=True)
os.makedirs(CN_DIR, exist_ok=True)

JOBS = {}
JOBS_LOCK = threading.Lock()
TRANSLATE_CACHE = {}
CACHE_LOCK = threading.Lock()


def sanitize_filename(name: str) -> str:
    name = os.path.basename(name or "").strip()
    name = re.sub(r'[<>:"/\\|?*]', "_", name)
    return name or f"model_{uuid.uuid4().hex[:8]}.safetensors"


def scan_folder(folder: str):
    items = []
    if not os.path.isdir(folder):
        return items
    for root, _, files in os.walk(folder):
        for fn in files:
            if fn.lower().endswith((".safetensors", ".pt", ".ckpt", ".pth")):
                full = os.path.join(root, fn)
                try:
                    mb = round(os.path.getsize(full) / (1024 * 1024), 1)
                except OSError:
                    mb = 0.0
                items.append({"name": fn, "size_mb": mb})
    items.sort(key=lambda x: x["name"].lower())
    return items


def trigger_forge_refresh():
    try:
        req = urllib.request.Request(f"{FORGE_URL}/sdapi/v1/refresh-loras", data=b"{}", method="POST")
        req.add_header("Content-Type", "application/json")
        urllib.request.urlopen(req, timeout=5).read()
    except Exception:
        pass


def clean_sdxl_english(text: str) -> str:
    """Clean awkward literal translations into crisp SDXL-friendly English."""
    t = re.sub(r"\s+", " ", (text or "")).strip()
    t = re.sub(r"\s*[,;]+\s*", ", ", t)
    t = t.strip(" .,;")
    # Common Vietnamese->English literal phrase improvements for SDXL
    replacements = [
        (r"\b1 girl\b", "1girl"),
        (r"\b2 girls\b", "2girls"),
        (r"\b1 boy\b", "1boy"),
        (r"\bblur the background\b", "shallow depth of field, bokeh background"),
        (r"\bremove background\b", "blurred bokeh background"),
        (r"\bdelete background\b", "shallow depth of field, bokeh"),
        (r"\bmovie lighting\b", "cinematic lighting"),
        (r"\bcinematic style\b", "cinematic film still"),
        (r"\brealistic style\b", "photorealistic"),
        (r"\bsemi-realistic style\b", "semi-realistic"),
        (r"\bcompletely naked\b", "completely nude, naked"),
        (r"\bfull body photo\b", "full body shot"),
        (r"\bclose-up of face\b", "close-up portrait"),
        (r"\blooking straight at the camera\b", "looking at viewer, direct eye contact"),
    ]
    for pat, rep in replacements:
        t = re.sub(pat, rep, t, flags=re.IGNORECASE)
    return t


def fast_translate_vi_to_en(text: str) -> str:
    """Full-sentence (~0.2-0.4s) Vietnamese -> English translation with RAM cache."""
    clean = (text or "").strip()
    if not clean:
        return ""
    with CACHE_LOCK:
        if clean in TRANSLATE_CACHE:
            return TRANSLATE_CACHE[clean]

    url = (
        "https://translate.googleapis.com/translate_a/single"
        "?client=gtx&sl=auto&tl=en&dt=t&q=" + urllib.parse.quote(clean)
    )
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    raw_en = "".join(seg[0] for seg in (data[0] or []) if seg and seg[0]).strip()
    translated = clean_sdxl_english(raw_en)

    with CACHE_LOCK:
        if len(TRANSLATE_CACHE) > 500:
            TRANSLATE_CACHE.clear()
        TRANSLATE_CACHE[clean] = translated
    return translated


def extract_json_object(text: str) -> str:
    cleaned = (text or "").strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        json.loads(cleaned)
        return cleaned
    except Exception:
        pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        candidate = cleaned[start : end + 1]
        try:
            json.loads(candidate)
            return candidate
        except Exception:
            pass
    return cleaned


def download_worker(job_id: str, url: str, filename: str, target: str, api_key: str):
    dest_dir = CN_DIR if target == "controlnet" else LORA_DIR
    os.makedirs(dest_dir, exist_ok=True)
    safe_name = sanitize_filename(filename)
    dest_path = os.path.join(dest_dir, safe_name)
    tmp_path = dest_path + ".part"

    final_url = url
    headers = {"User-Agent": "Mozilla/5.0 LocalAIStudio/10.5"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
        if "civitai.com" in final_url and "token=" not in final_url:
            sep = "&" if "?" in final_url else "?"
            final_url = f"{final_url}{sep}token={urllib.parse.quote(api_key)}"

    try:
        req = urllib.request.Request(final_url, headers=headers)
        with urllib.request.urlopen(req, timeout=60) as resp:
            total = int(resp.headers.get("Content-Length") or 0)
            downloaded = 0
            chunk_size = 1024 * 256
            with open(tmp_path, "wb") as f:
                while True:
                    chunk = resp.read(chunk_size)
                    if not chunk:
                        break
                    f.write(chunk)
                    downloaded += len(chunk)
                    pct = round((downloaded / total) * 100, 1) if total > 0 else 0.0
                    with JOBS_LOCK:
                        JOBS[job_id].update({
                            "state": "downloading",
                            "percent": pct,
                            "downloaded_mb": round(downloaded / (1024 * 1024), 1),
                            "total_mb": round(total / (1024 * 1024), 1),
                        })
        os.replace(tmp_path, dest_path)
        if target != "controlnet":
            trigger_forge_refresh()
        with JOBS_LOCK:
            JOBS[job_id].update({"state": "done", "percent": 100.0, "filename": safe_name})
        print(f"[DONE] Saved {safe_name} -> {dest_dir}")
    except Exception as exc:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        with JOBS_LOCK:
            JOBS[job_id].update({"state": "error", "error": str(exc)})
        print(f"[ERROR] {safe_name}: {exc}")


class BridgeHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _cors(self, status=200, ctype="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def _json(self, data, status=200):
        self._cors(status)
        self.wfile.write(json.dumps(data, ensure_ascii=False).encode("utf-8"))

    def do_OPTIONS(self):
        self._cors(204)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path in ("/health", "/ping"):
            return self._json({
                "status": "ok",
                "version": "10.5",
                "fast_translate": True,
                "lora_dir": LORA_DIR,
                "controlnet_dir": CN_DIR,
            })

        if parsed.path == "/status/files":
            return self._json({
                "status": "ok",
                "loras": scan_folder(LORA_DIR),
                "controlnet": scan_folder(CN_DIR),
            })

        if parsed.path == "/download/status":
            job_id = (qs.get("id") or [""])[0]
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                return self._json({"state": "error", "error": "Job not found"}, 404)
            return self._json(job)

        if parsed.path == "/translate":
            q = (qs.get("q") or [""])[0].strip()
            if not q:
                return self._json({"ok": True, "translated": ""})
            try:
                return self._json({"ok": True, "translated": fast_translate_vi_to_en(q)})
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 502)

        if parsed.path in ("/proxy-image", "/fetch-image"):
            img_url = (qs.get("url") or [""])[0].strip()
            if not img_url:
                return self._json({"error": "Missing url"}, 400)
            try:
                req = urllib.request.Request(img_url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    raw = resp.read()
                    ctype = resp.headers.get("Content-Type", "").split(";")[0].strip()
                    if not ctype.startswith("image/"):
                        ctype = mimetypes.guess_type(img_url)[0] or "image/jpeg"
                b64 = base64.b64encode(raw).decode("ascii")
                return self._json({"data_url": f"data:{ctype};base64,{b64}"})
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)

        if parsed.path == "/ollama/status":
            try:
                req = urllib.request.Request(f"{OLLAMA_URL}/api/tags")
                with urllib.request.urlopen(req, timeout=3) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                models = [m.get("name") for m in data.get("models", []) if m.get("name")]
                return self._json({"online": True, "models": models})
            except Exception as exc:
                return self._json({"online": False, "models": [], "error": str(exc)})

        return self._json({"error": "Not found"}, 404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
        except Exception:
            return self._json({"error": "Invalid JSON"}, 400)

        if parsed.path == "/translate":
            text = (body.get("text") or "").strip()
            if not text:
                return self._json({"ok": True, "translated": ""})
            try:
                return self._json({"ok": True, "translated": fast_translate_vi_to_en(text)})
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 502)

        if parsed.path == "/download":
            url = (body.get("url") or "").strip()
            filename = (body.get("filename") or "").strip()
            target = (body.get("target") or "lora").strip().lower()
            api_key = (body.get("api_key") or "").strip()
            if not url:
                return self._json({"error": "Missing url"}, 400)
            job_id = uuid.uuid4().hex[:12]
            with JOBS_LOCK:
                JOBS[job_id] = {
                    "state": "downloading", "percent": 0.0,
                    "downloaded_mb": 0.0, "total_mb": 0.0,
                    "filename": sanitize_filename(filename), "error": ""
                }
            threading.Thread(target=download_worker, args=(job_id, url, filename, target, api_key), daemon=True).start()
            return self._json({"id": job_id, "job_id": job_id, "status": "started"})

        if parsed.path == "/ollama/chat":
            model = body.get("model") or "qwen2.5:1.5b"
            messages = body.get("messages") or []
            payload = {
                "model": model,
                "messages": messages,
                "stream": False,
                "format": "json",
                "keep_alive": "10m",
                "options": {
                    "num_gpu": 0,
                    "num_ctx": int(body.get("num_ctx", 1024)),
                    "num_predict": int(body.get("num_predict", 200)),
                    "temperature": float(body.get("temperature", 0.3)),
                    "top_p": 0.9,
                    "repeat_penalty": 1.1,
                },
            }
            try:
                req = urllib.request.Request(
                    f"{OLLAMA_URL}/api/chat",
                    data=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=60) as resp:
                    res_data = json.loads(resp.read().decode("utf-8"))
                msg = res_data.get("message", {})
                if isinstance(msg, dict) and isinstance(msg.get("content"), str):
                    msg["content"] = extract_json_object(msg["content"])
                return self._json({"ok": True, "message": msg})
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 502)

        return self._json({"error": "Not found"}, 404)


if __name__ == "__main__":
    print("====================================================")
    print(f" LocalAI Studio v10.5 Bridge running on http://{HOST}:{PORT}")
    print(f" Full-Sentence Translate : /translate (0.3s, SDXL-cleaned)")
    print(f" Ollama CPU proxy        : {OLLAMA_URL} (num_gpu=0, fast JSON)")
    print("====================================================")
    ThreadingHTTPServer((HOST, PORT), BridgeHandler).serve_forever()