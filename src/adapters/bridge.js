import crypto from 'node:crypto';

// Hàng đợi job giữa server và userscript Tampermonkey (chạy trong tab AI Studio).
const queue = [];          // job chờ userscript nhận
const waiting = new Map(); // id -> { resolve, reject, timer }
let lastPollAt = 0;
let isPaused = false;

export function bridgeStatus() {
  const ago = Date.now() - lastPollAt;
  // Giữ 60s để tránh Chrome throttle timer ở tab AI Studio chạy nền làm rớt kết nối giả
  const alive = (lastPollAt > 0 && ago < 60000) || waiting.size > 0;
  return {
    connected: alive && !isPaused,
    paused: alive && isPaused,
    lastPollAgoMs: lastPollAt ? ago : null,
    queued: queue.length,
    running: waiting.size
  };
}

export function enqueueRaw(job, timeoutMs = 240000) {
  const st = bridgeStatus();
  if (st.paused) {
    return Promise.reject(new Error('Userscript AI Studio đang tạm dừng. Hãy bấm "Tiếp tục" trên bảng Drama Bridge.'));
  }
  if (!st.connected) {
    return Promise.reject(new Error('Userscript AI Studio chưa kết nối. Mở aistudio.google.com, bật script "AI Studio Drama Bridge", gõ "hi" + Run 1 lần.'));
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      const i = queue.findIndex((j) => j.id === id);
      if (i >= 0) queue.splice(i, 1);
      reject(new Error('Hết thời gian chờ AI Studio (240s).'));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    queue.push({ id, ...job });
  });
}

export async function enqueueJob(job, timeoutMs) {
  const r = await enqueueRaw(job, timeoutMs);
  return r.text;
}

export function pollJob() {
  lastPollAt = Date.now();
  isPaused = false;
  return { job: queue.shift() || null };
}

export function pingBridge({ paused = false } = {}) {
  lastPollAt = Date.now();
  isPaused = Boolean(paused);
  return { ok: true };
}

export function completeJob({ id, text, images, debug }) {
  lastPollAt = Date.now();
  isPaused = false;
  const w = waiting.get(id);
  if (!w) return false;
  clearTimeout(w.timer);
  waiting.delete(id);
  w.resolve({ text: String(text || ''), images: Array.isArray(images) ? images : [], debug: debug || '' });
  return true;
}

export function failJob({ id, error }) {
  lastPollAt = Date.now();
  const w = waiting.get(id);
  if (!w) return false;
  clearTimeout(w.timer);
  waiting.delete(id);
  w.reject(new Error(`AI Studio lỗi: ${error || 'không rõ'}`));
  return true;
}
