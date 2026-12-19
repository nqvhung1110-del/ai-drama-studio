// ==UserScript==
// @name AI Studio Drama Bridge (Hydrogen / Helium / Neon)
// @namespace http://tampermonkey.net/
// @version 2.3.0
// @description Ket noi AI Drama Studio (localhost:3456) voi AI Studio, khong can API key
// @match https://aistudio.google.com/*
// @run-at document-start
// @grant GM_xmlhttpRequest
// @grant unsafeWindow
// @connect 127.0.0.1
// ==/UserScript==
(function () {
"use strict";
if (window !== window.top) return;
const W = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
if (W.__dramaBridgeInstanceActive) {
  console.warn("[Drama Bridge] Đã có 1 bản script khác đang chạy trên tab này, bỏ qua bản trùng.");
  return;
}
W.__dramaBridgeInstanceActive = true;
const BRIDGE_BASE = "http://127.0.0.1:3456";
const GENERATE_URL =
"https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent";
const GENERATE_PATH =
"/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent";
const CFG_KEY = "drama_bridge_cfg_v2";
function loadCfg() {
  try { return JSON.parse(localStorage.getItem(CFG_KEY) || "{}"); } catch { return {}; }
}
function saveCfg() {
  try {
    const pos = panelEl ? { left: panelEl.style.left, top: panelEl.style.top } : undefined;
    localStorage.setItem(CFG_KEY, JSON.stringify({ selectedModel, forceModel, pos }));
  } catch {}
}
const savedCfg = loadCfg();
let capturedHeaders = {};
let isBusy = false;
let bridgeEnabled = true;
let paused = false;
let forceModel = typeof savedCfg.forceModel === "boolean" ? savedCfg.forceModel : true;
let selectedModel = typeof savedCfg.selectedModel === "string" && ["4-hydrogen", "helium", "4-neon", "gemini-4-hydrogen", "gemini-helium", "gemini-4-neon"].includes(savedCfg.selectedModel)
  ? savedCfg.selectedModel
  : "gemini-4-hydrogen";
let currentAbort = null;
const runLog = [];
let statusEl, logEl, panelEl, bodyEl, pauseBtn, forceBtn, hdrEl;
const MODEL_CHIPS = ["4-hydrogen", "helium", "4-neon"];
function sleep(ms) {
return new Promise((r) => setTimeout(r, ms));
}
async function sha256Hex(text) {
const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha1Hex(text) {
const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function getCookie(name) {
const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
return m ? m[1] : null;
}
async function freshAuthHeader() {
try {
const sapisid = getCookie("SAPISID") || getCookie("__Secure-1PAPISID") || getCookie("APISID");
if (!sapisid) return null;
const s1p = getCookie("__Secure-1PAPISID") || sapisid;
const s3p = getCookie("__Secure-3PAPISID") || sapisid;
const ts = Math.floor(Date.now() / 1000);
const calc = (v) => sha1Hex(`${ts} ${v} ${W.location.origin}`);
return [
`SAPISIDHASH ${ts}_${await calc(sapisid)}`,
`SAPISID1PHASH ${ts}_${await calc(s1p)}`,
`SAPISID3PHASH ${ts}_${await calc(s3p)}`,
].join(" ");
} catch {
return null;
}
}
function gmRequest(method, url, data, timeout = 15000) {
return new Promise((resolve, reject) => {
GM_xmlhttpRequest({
method,
url,
data: data ? JSON.stringify(data) : undefined,
headers: data ? { "Content-Type": "application/json" } : {},
timeout,
onload: (res) => {
try {
resolve({ status: res.status, body: JSON.parse(res.responseText || "{}") });
} catch {
resolve({ status: res.status, body: res.responseText });
}
},
onerror: (err) => reject(err || new Error("Network error")),
ontimeout: () => reject(new Error("Timeout")),
});
});
}
// Hook WAA Snapshot & XHR Header
function installHooks() {
try {
const ms = W.default_MakerSuite;
if (ms && (!W.__dramaSnapKey || !ms[W.__dramaSnapKey]?.__dramaWrapped)) {
for (const k of Object.keys(ms)) {
if (typeof ms[k] === "function" && ms[k].toString().includes(".snapshot({")) {
const orig = ms[k];
const wrapped = function (...args) {
if (args[0]) W.__dramaWaaService = args[0];
return orig.apply(this, args);
};
wrapped.__dramaWrapped = true;
ms[k] = wrapped;
W.__dramaSnapKey = k;
break;
}
}
}
} catch {}
try {
const proto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
if (proto && !proto.__dramaXhrHooked) {
proto.__dramaXhrHooked = true;
const origOpen = proto.open;
const origSetRH = proto.setRequestHeader;
const origSend = proto.send;
const urls = new WeakMap();
const hdrs = new WeakMap();
proto.open = function (m, u, ...rest) {
urls.set(this, String(u || ""));
return origOpen.call(this, m, u, ...rest);
};
proto.setRequestHeader = function (k, v) {
const map = hdrs.get(this) || {};
map[String(k).toLowerCase()] = String(v);
hdrs.set(this, map);
return origSetRH.call(this, k, v);
};
proto.send = function (body) {
try {
const path = new URL(urls.get(this) || "", W.location.href).pathname;
if (path === GENERATE_PATH) {
const map = hdrs.get(this) || {};
if (map["x-goog-api-key"]) capturedHeaders = { ...map };
}
} catch {}
return origSend.call(this, body);
};
}
} catch {}
}
if (!W.__dramaOrigFetch && W.fetch) {
W.__dramaOrigFetch = W.fetch;
W.fetch = function (input, init) {
try {
const u = typeof input === "string" ? input : input && input.url;
if (u && new URL(u, W.location.href).pathname === GENERATE_PATH) {
const h = new Headers((init && init.headers) || (input && input.headers) || {});
const map = {};
h.forEach((v, k) => (map[k.toLowerCase()] = v));
if (map["x-goog-api-key"]) capturedHeaders = map;
}
} catch {}
return W.__dramaOrigFetch.apply(this, arguments);
};
}
setInterval(installHooks, 1200);
function isWaaReady() {
return Boolean(capturedHeaders["x-goog-api-key"] && W.__dramaWaaService && W.__dramaSnapKey);
}
async function takeProof(digest) {
const fn = W.default_MakerSuite && W.default_MakerSuite[W.__dramaSnapKey];
if (!fn || !W.__dramaWaaService) throw new Error("Chua co WAA. Hay go 'hi' va bam Run 1 lan tren AI Studio!");
const proof = await fn(W.__dramaWaaService, digest);
if (typeof proof !== "string" || !proof.startsWith("!")) throw new Error("WAA proof loi");
return proof;
}
// Parse Sparse JSON Stream
function normalizeSparseJSON(text) {
let out = "", inStr = false, esc = false, prev = "";
for (const ch of text) {
if (inStr) {
out += ch;
if (esc) esc = false;
else if (ch === "\\") esc = true;
else if (ch === '"') inStr = false;
prev = ch;
continue;
}
if (ch === '"') { inStr = true; out += ch; prev = ch; continue; }
if (/\s/.test(ch)) continue;
if (ch === "," && (prev === "[" || prev === ",")) out += "null,";
else if (ch === "]" && prev === ",") out += "null]";
else out += ch;
prev = ch;
}
return out;
}
function extractText(node, outList) {
if (!Array.isArray(node)) return;
if (node.length >= 2 && Array.isArray(node[0]) && node[1] === "model") {
for (const part of node[0]) {
if (Array.isArray(part) && part[0] === null && typeof part[1] === "string" && part[1]) {
const isThought = part.length > 2 && part.slice(2).some((x) => x === 1 || x === true);
if (!isThought) outList.push(part[1]);
}
}
return;
}
for (const child of node) {
if (Array.isArray(child)) extractText(child, outList);
}
}

function modelFullName(name) {
  const n = String(name || "").replace(/^models\//, "").trim();
  return n.startsWith("gemini-") ? n : "gemini-" + n;
}

async function executeJob(job) {
  if (!isWaaReady()) {
    const missing = [
      !capturedHeaders["x-goog-api-key"] ? "key" : null,
      !W.__dramaWaaService ? "svc" : null,
      !W.__dramaSnapKey ? "snap" : null
    ].filter(Boolean).join(",");
    throw new Error(`Chua lay duoc WAA (thieu: ${missing})! Hay go 'hi' vao AI Studio va bam Run 1 lan.`);
  }
  const isImage = job.kind === "image";
  const modelId = isImage ? modelFullName(job.model) : forceModel ? modelFullName(selectedModel) : modelFullName(job.model || selectedModel);
  const combinedPrompt = job.systemText ? `${job.systemText}\n\n${job.userText}` : job.userText;
  const proof = await takeProof(await sha256Hex(combinedPrompt));
  const isGen4 = modelId.startsWith("gemini-4");
  const base = isImage
    ? [null, null, null, null, null, null, null, null, null, null, null, null, null, 1]
    : [null, null, null, 65536, job.temperature || 0.7, 0.95, 64, null, null, null, null, null, null, 1, null, null, [1, null, null, 3]];
  const genCfg = !isImage && isGen4 ? [...base, ...new Array(28).fill(null), 1] : base;
  const userParts = [];
  const refList = isImage && Array.isArray(job.refImages) ? job.refImages : [];
  for (const ref of refList) {
    if (ref && ref.dataBase64) {
      // Inline image part cho AI Studio GenerateContent RPC
      userParts.push([null, null, [ref.mimeType || "image/png", ref.dataBase64]]);
    }
  }
  userParts.push([null, combinedPrompt]);
  const safety = [[null, null, 7, 5], [null, null, 8, 5], [null, null, 9, 5], [null, null, 10, 5]];
  const makeWire = (parts, cfg) => [`models/${modelId}`, [[parts, "user"]], safety, cfg, proof];
  const wire = makeWire(userParts, genCfg);
  const wireTextOnly = makeWire([[null, combinedPrompt]], genCfg);
  const wireMinimal = makeWire([[null, combinedPrompt]], []);
  const headers = { ...capturedHeaders };
  delete headers["content-length"]; delete headers.host; delete headers.connection;
  headers["content-type"] = "application/json+protobuf";
  const freshAuth = await freshAuthHeader();
  if (freshAuth) headers.authorization = freshAuth;

  currentAbort = new AbortController();
  const startMs = Date.now();
  const taskLabel = isImage ? "Dang tao anh" : "Dang viet kich ban";
  const ticker = setInterval(() => setStatus(`${taskLabel} (${modelId}): ${Math.floor((Date.now() - startMs) / 1000)}s...`, "#38bdf8"), 1000);
  try {
    const doPost = (payload) => (W.__dramaOrigFetch || W.fetch).call(W, GENERATE_URL, {
      method: "POST", headers, body: JSON.stringify(payload), credentials: "include", signal: currentAbort.signal,
    });
    let resp = await doPost(wire);
    // Nếu model ảnh từ chối inline reference image (HTTP 400 hoặc 403), tự fallback sang prompt text
    if (!resp.ok && (resp.status === 400 || resp.status === 403) && isImage && refList.length > 0) {
      console.warn("[Drama Bridge] Model ảnh từ chối ảnh tham chiếu, thử lại không kèm ref...");
      resp = await doPost(wireTextOnly);
    }
    // Nếu vẫn 400 do bất kỳ tham số genCfg nào (max_output_tokens, temperature, topP, topK, thinkingLevel...),
    // tự gửi lại với genCfg rỗng [] để dùng mặc định của model
    if (!resp.ok && resp.status === 400 && isImage) {
      console.warn("[Drama Bridge] Model ảnh từ chối genCfg, thử lại với genCfg mặc định rỗng []...");
      resp = await doPost(wireMinimal);
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 400)}`);
    const rawText = await resp.text();
    if (isImage) {
      const found = [];
      const re = /(?:iVBORw0KGgo|\/9j\/|UklGR)[A-Za-z0-9+\/=_\\-]{2000,}/g;
      let m;
      while ((m = re.exec(rawText))) {
        found.push(m[0].replace(/\\\//g, "/").replace(/\\u003d/g, "=").replace(/-/g, "+").replace(/_/g, "/"));
      }
      found.sort((a, b) => b.length - a.length);
      const dbgTxt = found.length ? `${found.length} anh` : "khong thay anh. Resp: " + rawText.slice(0, 400);
      await gmRequest("POST", `${BRIDGE_BASE}/bridge/done`, { id: job.id, text: "", images: found.slice(0, 1), debug: dbgTxt }, 60000);
      setStatus(found.length ? `Xong anh (${modelId})` : "Khong co anh trong phan hoi: xem Copy Debug", found.length ? "#4ade80" : "#f87171");
      pushLog(modelId, found.length ? "ANH OK" : "ANH TRONG", Date.now() - startMs);
      window.__dramaLastResp = rawText.slice(0, 2000);
      return;
    }
    let fullOut = "", depth = 0, inStr = false, esc = false, start = -1, outer = false;
    for (let i = 0; i < rawText.length; i++) {
      const ch = rawText[i];
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "[") { if (!outer) { outer = true; depth = 1; } else { depth++; if (depth === 2) start = i; } }
      else if (ch === "]" && outer) {
        if (depth === 2 && start !== -1) {
          try { const parts = []; extractText(JSON.parse(normalizeSparseJSON(rawText.slice(start, i + 1))), parts); fullOut += parts.join(""); } catch {}
          start = -1;
        }
        depth--;
      }
    }
    if (!fullOut.trim()) throw new Error("Khong nhan duoc noi dung tu Google");
    await gmRequest("POST", `${BRIDGE_BASE}/bridge/done`, { id: job.id, text: fullOut });
    setStatus(`Xong (${fullOut.length} ky tu) voi ${modelId}!`, "#4ade80");
    pushLog(modelId, "OK", Date.now() - startMs);
  } catch (e) {
    pushLog(modelId, e.name === "AbortError" ? "NGAT" : "LOI", Date.now() - startMs);
    throw e;
  } finally {
    clearInterval(ticker);
    currentAbort = null;
  }
}

function pushLog(model, state, ms) {
  runLog.unshift(`${new Date().toLocaleTimeString()} | ${model} | ${state} | ${(ms / 1000).toFixed(1)}s`);
  runLog.length = Math.min(runLog.length, 5);
  if (logEl) logEl.textContent = runLog.join("\n") || "Chua co luot chay nao.";
}

function setStatus(txt, color = "#94a3b8") {
  if (statusEl) { statusEl.textContent = txt; statusEl.style.color = color; }
}

function btn(label, css, onclick) {
  const b = document.createElement("button");
  b.textContent = label;
  b.style.cssText = "padding:6px 8px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;font-size:11px;font-weight:700;cursor:pointer;" + (css || "");
  b.onclick = onclick;
  return b;
}

function refreshBtns() {
  pauseBtn.textContent = paused ? "Tiep tuc" : "Tam dung";
  pauseBtn.style.background = paused ? "#166534" : "#1e293b";
  forceBtn.textContent = forceModel ? `Ep model -> ${modelFullName(selectedModel)}: BAT` : "Ep model: TAT (theo Studio)";
  forceBtn.style.background = forceModel ? "#14532d" : "#1e293b";
  for (const c of chipEls) {
    const on = modelFullName(selectedModel) === modelFullName(c.dataset.m);
    c.style.background = on ? "#1d4ed8" : "#1e293b";
  }
}
const chipEls = [];

function mountUI() {
  if (document.getElementById("drama-bridge-box") || !document.body) return;
  const box = document.createElement("div");
  panelEl = box;
  box.id = "drama-bridge-box";
  const startLeft = savedCfg.pos?.left || "96px";
  const startTop = savedCfg.pos?.top || "94px";
  box.style.cssText = `position:fixed;left:${startLeft};top:${startTop};z-index:2147483647;width:296px;background:#0b1220;color:#e2e8f0;border:1px solid #1e3a8a;border-radius:10px;padding:8px;font-family:system-ui,sans-serif;font-size:11px;box-shadow:0 10px 25px rgba(0,0,0,.5);display:flex;flex-direction:column;gap:6px;`;

  hdrEl = document.createElement("div");
  hdrEl.style.cssText = "display:flex;justify-content:space-between;align-items:center;cursor:move;font-weight:700;color:#60a5fa;";
  hdrEl.textContent = "Drama Bridge v2.3 (3456)";
  const minBtn = btn("—", "padding:2px 8px;", () => { bodyEl.style.display = bodyEl.style.display === "none" ? "flex" : "none"; });
  hdrEl.appendChild(minBtn);

  statusEl = document.createElement("div");
  statusEl.style.cssText = "padding:6px;background:#0f172a;border:1px solid #1e293b;border-radius:6px;line-height:1.35;";
  statusEl.textContent = "Dang ket noi Drama Studio...";

  bodyEl = document.createElement("div");
  bodyEl.style.cssText = "display:flex;flex-direction:column;gap:6px;";

  const row1 = document.createElement("div");
  row1.style.cssText = "display:flex;gap:6px;";
  pauseBtn = btn("Tam dung", "flex:1;", () => { paused = !paused; refreshBtns(); });
  const stopBtn = btn("Ngat", "background:#7f1d1d;border-color:#dc2626;", () => { if (currentAbort) currentAbort.abort(); });
  row1.append(pauseBtn, stopBtn);

  forceBtn = btn("", "", () => { forceModel = !forceModel; saveCfg(); refreshBtns(); });

  const chips = document.createElement("div");
  chips.style.cssText = "display:flex;gap:5px;flex-wrap:wrap;";
  for (const m of MODEL_CHIPS) {
    const c = btn(m, "padding:4px 7px;", () => { selectedModel = m; saveCfg(); refreshBtns(); });
    c.dataset.m = m;
    chipEls.push(c);
    chips.appendChild(c);
  }

  logEl = document.createElement("pre");
  logEl.style.cssText = "margin:0;padding:6px;background:#0f172a;border:1px solid #1e293b;border-radius:6px;color:#94a3b8;font-size:10px;white-space:pre-wrap;";
  logEl.textContent = "Chua co luot chay nao.";

  const dbg = btn("Copy Debug", "", () => {
    const txt = `WAA ${isWaaReady() ? "OK" : "CHUA"} | key:${!!capturedHeaders["x-goog-api-key"]} svc:${!!W.__dramaWaaService} snap:${W.__dramaSnapKey || "-"} | model:${modelFullName(selectedModel)} force:${forceModel} | paused:${paused}\n` + runLog.join("\n");
    navigator.clipboard.writeText(txt + "\nLAST_RESP: " + (window.__dramaLastResp || "")).then(() => setStatus("Da copy debug", "#4ade80")).catch(() => setStatus(txt, "#fbbf24"));
  });

  bodyEl.append(row1, forceBtn, chips, document.createTextNode("5 luot gan nhat:"), logEl, dbg);
  box.append(hdrEl, statusEl, bodyEl);
  document.body.appendChild(box);
  refreshBtns();

  // keo tha panel
  let dx = 0, dy = 0, drag = false;
  hdrEl.onmousedown = (e) => { if (e.target === minBtn) return; drag = true; dx = e.clientX - box.offsetLeft; dy = e.clientY - box.offsetTop; e.preventDefault(); };
  document.addEventListener("mousemove", (e) => { if (drag) { box.style.left = e.clientX - dx + "px"; box.style.top = e.clientY - dy + "px"; } });
  document.addEventListener("mouseup", () => { if (drag) { drag = false; saveCfg(); } });
}

setInterval(mountUI, 1500);

async function pollLoop() {
  let failCount = 0;
  while (true) {
    if (!isBusy && bridgeEnabled && !paused) {
      try {
        const res = await gmRequest("GET", `${BRIDGE_BASE}/bridge/poll`, null, 10000);
        failCount = 0;
        if (res.status === 200 && res.body && res.body.job) {
          isBusy = true;
          try {
            await executeJob(res.body.job);
          } catch (err) {
            const msg = err.name === "AbortError" ? "Da ngat thu cong" : err.message || String(err);
            setStatus(`Loi: ${msg}`, "#f87171");
            await gmRequest("POST", `${BRIDGE_BASE}/bridge/error`, { id: res.body.job.id, status: 502, error: msg }).catch(() => {});
          } finally {
            isBusy = false;
          }
        } else if (res.status === 200) {
          setStatus(`Online | ${isWaaReady() ? "WAA san sang" : "Cho WAA: go 'hi' + Run 1 lan"}`, isWaaReady() ? "#4ade80" : "#fbbf24");
        }
      } catch {
        failCount++;
        setStatus("Chua bat Start-Studio.bat (127.0.0.1:3456)", "#f87171");
      }
    } else if (paused && !isBusy) {
      setStatus("Dang TAM DUNG - khong nhan job", "#fbbf24");
    }
    await sleep(failCount > 0 ? Math.min(3000, 600 * failCount) : 500);
  }
}

// Heartbeat giữ trạng thái kết nối kể cả khi đang chạy job hoặc tạm dừng
setInterval(() => {
  if (isBusy || paused) {
    gmRequest("GET", `${BRIDGE_BASE}/bridge/ping?paused=${paused ? 1 : 0}`, null, 4000).catch(() => {});
  }
}, 3000);

pollLoop();
})();
