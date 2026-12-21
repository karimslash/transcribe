'use strict';

/* ============================================================
   تفريغ فيديو/صوت إلى نص — بدون سيرفر
   المسار: الملف -> صوت -> تقطيع -> تفريغ (Gemini أو Groq) -> نص + srt
   ============================================================ */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';

const KEY_STORE = 'key_v2';
const PREF_STORE = 'prefs_v2';
const SAMPLE_RATE = 16000;

const INLINE_AUDIO_MAX = 12 * 1024 * 1024;   // صوت صغير بيتبعت زي ما هو (base64 ~16 ميجا)
const WAV_CHUNK_SECONDS = 300;               // 5 دقايق WAV = 9.6 ميجا (تحت حد 20 ميجا للطلب)
const COMPRESSED_CHUNK_SECONDS = 300;        // 5 دقايق mp3 ≈ 1.2 ميجا
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(navigator.userAgent);
const MAX_BYTES = (IS_MOBILE ? 120 : 300) * 1024 * 1024;

const VENDOR = 'vendor/';

const PROVIDERS = {
  gemini: {
    label: 'Gemini',
    match: (k) => /^AIza[0-9A-Za-z_\-]{20,}$/.test(k),
    keyUrl: 'https://aistudio.google.com/apikey',
    models: [{ id: 'gemini-transcribe-1', label: 'Gemini Transcribe 1 — تفريغ مخصص' }],
    defaultModel: 'gemini-transcribe-1',
  },
  groq: {
    label: 'Groq',
    match: (k) => /^gsk_[0-9A-Za-z]{20,}$/.test(k),
    keyUrl: 'https://console.groq.com/keys',
    models: [
      { id: 'whisper-large-v3-turbo', label: 'Whisper turbo — أسرع' },
      { id: 'whisper-large-v3', label: 'Whisper large-v3 — أدق' },
    ],
    defaultModel: 'whisper-large-v3-turbo',
  },
};

const $ = (id) => document.getElementById(id);
const el = {
  keyInput: $('keyInput'), keySave: $('keySave'), keyTest: $('keyTest'), keyClear: $('keyClear'),
  keyState: $('keyState'), keyMsg: $('keyMsg'),
  drop: $('drop'), fileInput: $('fileInput'), urlInput: $('urlInput'), urlGo: $('urlGo'),
  inputMsg: $('inputMsg'), modelSel: $('modelSel'), langSel: $('langSel'),
  progressCard: $('progressCard'), progTitle: $('progTitle'), barFill: $('barFill'),
  stageLine: $('stageLine'), progHint: $('progHint'), logList: $('logList'), cancelBtn: $('cancelBtn'),
  resultCard: $('resultCard'), resultMeta: $('resultMeta'), segments: $('segments'),
  copyBtn: $('copyBtn'), txtBtn: $('txtBtn'), srtBtn: $('srtBtn'), newBtn: $('newBtn'),
  limDesktop: $('limDesktop'), limMobile: $('limMobile'),
};

const state = {
  busy: false, cancelled: false, xhr: null, provider: '', model: '',
  segments: [], text: '', duration: 0, language: '', sourceName: '', elapsed: 0,
};

/* ---------------- أدوات ---------------- */

class AppError extends Error {
  constructor(code, message, extra) { super(message); this.code = code; Object.assign(this, extra || {}); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtClock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
};
const fmtSize = (b) => (b >= 1024 * 1024 ? (b / 1024 / 1024).toFixed(1) + ' ميجا' : Math.max(1, Math.round(b / 1024)) + ' كيلو');

function showMsg(node, text, kind) {
  if (!text) { node.hidden = true; node.textContent = ''; return; }
  node.hidden = false; node.textContent = text; node.className = 'msg' + (kind ? ' ' + kind : '');
}
function logLine(text) {
  const d = document.createElement('div');
  d.textContent = text;
  el.logList.appendChild(d);
  el.logList.scrollTop = el.logList.scrollHeight;
}

/* ---------------- المفتاح ---------------- */

function getKey() { try { return (localStorage.getItem(KEY_STORE) || '').trim(); } catch (_) { return ''; } }
function providerFor(key) {
  for (const [id, p] of Object.entries(PROVIDERS)) if (p.match(key)) return id;
  return '';
}
function renderModels(provider, keep) {
  const p = PROVIDERS[provider];
  el.modelSel.innerHTML = '';
  if (!p) { el.modelSel.disabled = true; el.modelSel.innerHTML = '<option>حط المفتاح الأول</option>'; return; }
  el.modelSel.disabled = false;
  for (const m of p.models) {
    const o = document.createElement('option');
    o.value = m.id; o.textContent = m.label;
    el.modelSel.appendChild(o);
  }
  el.modelSel.value = (keep && p.models.some((m) => m.id === keep)) ? keep : p.defaultModel;
}
function refreshKeyState() {
  const k = getKey();
  const prov = providerFor(k);
  state.provider = prov;
  if (k && prov) {
    el.keyState.textContent = 'مفتاح ' + PROVIDERS[prov].label + ' محفوظ';
    el.keyState.className = 'pill ok';
    el.keyInput.value = '';
    el.keyInput.placeholder = '••••••••  (محفوظ — الصق مفتاح جديد لو عايز تغيّره)';
  } else if (k) {
    el.keyState.textContent = 'مفتاح مش معروف';
    el.keyState.className = 'pill bad';
  } else {
    el.keyState.textContent = 'مفيش مفتاح';
    el.keyState.className = 'pill bad';
    el.keyInput.placeholder = 'AIza... أو gsk_...';
  }
  renderModels(prov);
}

el.keySave.addEventListener('click', () => {
  const v = el.keyInput.value.trim();
  if (!v) { showMsg(el.keyMsg, 'الصق المفتاح الأول.', 'warn'); return; }
  const prov = providerFor(v);
  if (!prov) {
    showMsg(el.keyMsg, 'المفتاح ده مش معروف. مفاتيح Gemini بتبدأ بـ AIza، ومفاتيح Groq بتبدأ بـ gsk_.', 'warn');
    return;
  }
  try { localStorage.setItem(KEY_STORE, v); } catch (_) {
    showMsg(el.keyMsg, 'المتصفح مش سامح بالحفظ (وضع تصفح خاص؟). المفتاح هيشتغل في الجلسة دي بس.', 'warn');
  }
  refreshKeyState();
  showMsg(el.keyMsg, 'اتحفظ. المفتاح في متصفحك بس.', 'ok');
});
el.keyClear.addEventListener('click', () => {
  try { localStorage.removeItem(KEY_STORE); } catch (_) {}
  refreshKeyState();
  showMsg(el.keyMsg, 'اتمسح من المتصفح.', 'ok');
});
el.keyTest.addEventListener('click', async () => {
  const k = getKey(); const prov = providerFor(k);
  if (!k || !prov) { showMsg(el.keyMsg, 'مفيش مفتاح محفوظ. الصقه واضغط حفظ.', 'warn'); return; }
  el.keyTest.disabled = true;
  showMsg(el.keyMsg, 'بختبر المفتاح…', '');
  try {
    if (prov === 'gemini') {
      const res = await fetch(GEMINI_BASE + '/models?pageSize=200', { headers: { 'x-goog-api-key': k } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showMsg(el.keyMsg, 'المفتاح مرفوض (' + ((data.error && data.error.message) || res.status) + ').', '');
      } else {
        const names = (data.models || []).map((m) => (m.name || '').split('/').pop());
        const has = names.includes('gemini-transcribe-1');
        showMsg(el.keyMsg, has ? 'المفتاح شغال ✓ وموديل التفريغ موجود.' : 'المفتاح شغال، بس موديل gemini-transcribe-1 مش ظاهر في حسابك. لو التفريغ رفض، ابعتلي الرسالة دي.', has ? 'ok' : 'warn');
      }
    } else {
      const res = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + k } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) showMsg(el.keyMsg, 'المفتاح مرفوض (' + ((data.error && data.error.message) || res.status) + ').', '');
      else showMsg(el.keyMsg, 'المفتاح شغال ✓', 'ok');
    }
  } catch (e) {
    showMsg(el.keyMsg, 'مش قادر أوصل للسيرفر. اتأكد من النت.', 'warn');
  } finally { el.keyTest.disabled = false; }
});

/* ---------------- الاختيارات ---------------- */

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_STORE) || '{}');
    if (p.lang !== undefined) el.langSel.value = p.lang;
    if (p.model) el.modelSel.dataset.want = p.model;
  } catch (_) {}
}
function savePrefs() {
  try { localStorage.setItem(PREF_STORE, JSON.stringify({ model: el.modelSel.value, lang: el.langSel.value })); } catch (_) {}
}
el.modelSel.addEventListener('change', savePrefs);
el.langSel.addEventListener('change', savePrefs);

/* ---------------- اختيار الملف ---------------- */

el.drop.addEventListener('click', () => el.fileInput.click());
el.drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); } });
el.fileInput.addEventListener('change', () => {
  const f = el.fileInput.files && el.fileInput.files[0];
  if (f) handleFile(f);
  el.fileInput.value = '';
});
['dragenter', 'dragover'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.remove('over'); }));
el.drop.addEventListener('drop', (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) handleFile(f);
});
el.urlGo.addEventListener('click', () => startFromUrl());
el.urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') startFromUrl(); });

function looksBlockedHost(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    return /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|facebook\.com|fb\.watch|instagram\.com|twitter\.com|x\.com|dailymotion\.com|netflix\.com)$/.test(h);
  } catch (_) { return false; }
}

async function startFromUrl() {
  if (state.busy) return;
  const raw = el.urlInput.value.trim();
  if (!raw) { showMsg(el.inputMsg, 'الصق لينك الأول.', 'warn'); return; }
  let url;
  try { url = new URL(raw); } catch (_) { showMsg(el.inputMsg, 'ده مش لينك صحيح. لازم يبدأ بـ https://', 'warn'); return; }
  if (!/^https?:$/.test(url.protocol)) { showMsg(el.inputMsg, 'اللينك لازم يبدأ بـ http أو https.', 'warn'); return; }
  if (looksBlockedHost(raw)) {
    showMsg(el.inputMsg, 'الموقع ده بيمنع تحميل الفيديو من المتصفح (يوتيوب وأمثاله)، فمش هينفع من هنا. نزّل الملف عندك وارفعه من فوق.', 'warn');
    return;
  }
  showMsg(el.inputMsg, '');
  state.sourceName = (decodeURIComponent(url.pathname.split('/').pop() || 'file')).slice(0, 80) || 'file';
  beginRun();
  setProgress(2, 'بجيب الملف من اللينك…', 'لو الموقع مش بيسمح لمتصفح تاني ينزّل منه، هيفشل — ساعتها نزّل الملف وارفعه.');
  let blob;
  try {
    blob = await fetchAsBlob(url.href, (p) => setProgress(2 + p * 8, 'بنزّل: ' + Math.round(p * 100) + '%', ''));
  } catch (e) {
    failRun(e instanceof AppError ? e : new AppError('fetch', 'مش قادر أجيب اللينك ده.'));
    return;
  }
  if (!blob.size) { failRun(new AppError('fetch', 'اللينك رجّع ملف فاضي.')); return; }
  const name = state.sourceName.includes('.') ? state.sourceName : state.sourceName + guessExt(blob.type);
  await processFile(new File([blob], name, { type: blob.type || '' }));
}

function guessExt(mime) {
  if (!mime) return '';
  const m = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'video/mp4': '.mp4', 'video/webm': '.webm' };
  return m[mime] || '';
}

async function fetchAsBlob(url, onProgress) {
  let res;
  try { res = await fetch(url, { mode: 'cors', redirect: 'follow' }); }
  catch (e) { throw new AppError('fetch', 'الاتصال باللينك فشل (يا اللينك مش موجود، يا الموقع مش بيسمح لمتصفح تاني ينزّل منه).'); }
  if (!res.ok) throw new AppError('fetch', 'اللينك رد بـ ' + res.status + '.');
  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body || !res.body.getReader) return await res.blob();
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (total) onProgress(Math.min(1, got / total));
    if (state.cancelled) { try { await reader.cancel(); } catch (_) {} throw new AppError('cancelled', 'اتلغى.'); }
  }
  return new Blob(parts, { type: res.headers.get('content-type') || '' });
}

/* ---------------- تشغيل ---------------- */

function beginRun() {
  state.busy = true; state.cancelled = false;
  state.segments = []; state.text = ''; state.language = ''; state.duration = 0;
  el.resultCard.hidden = true; el.progressCard.hidden = false; el.logList.innerHTML = '';
  el.progTitle.textContent = 'شغال…'; el.cancelBtn.disabled = false;
  setProgress(0, 'بجهّز…', '');
  showMsg(el.inputMsg, '');
}
function endRun() { state.busy = false; state.xhr = null; el.cancelBtn.disabled = true; }
function setProgress(pct, stage, hint) {
  if (typeof pct === 'number') el.barFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  if (stage !== undefined) el.stageLine.textContent = stage;
  if (hint !== undefined) el.progHint.textContent = hint;
}
function failRun(err) {
  endRun();
  const msg = err && err.message ? err.message : 'حصل خطأ مش متوقع.';
  setProgress(100, 'وقفت', '');
  el.progTitle.textContent = 'مكتملش';
  showMsg(el.inputMsg, msg, 'warn');
  logLine('✗ ' + msg);
  if (err && err.detail) logLine(String(err.detail).slice(0, 300));
}

async function handleFile(file) {
  if (state.busy) { showMsg(el.inputMsg, 'فيه ملف شغال دلوقتي. استنى أو اضغط إلغاء.', 'warn'); return; }
  if (!file || !file.size) { showMsg(el.inputMsg, 'الملف فاضي.', 'warn'); return; }
  state.sourceName = file.name || 'file';
  beginRun();
  await processFile(file);
}

async function processFile(file) {
  const key = getKey();
  const prov = providerFor(key);
  if (!key || !prov) {
    failRun(new AppError('nokey', 'محتاج مفتاح الأول (Gemini أو Groq). حطه في الكارت اللي فوق واضغط «حفظ»، وبعدها جرّب تاني.'));
    return;
  }
  state.provider = prov;
  state.model = el.modelSel.value || PROVIDERS[prov].defaultModel;
  if (file.size > MAX_BYTES) {
    failRun(new AppError('toobig', 'الملف ' + fmtSize(file.size) + '، والحد الآمن هنا ' + fmtSize(MAX_BYTES) + ' (' + (IS_MOBILE ? 'موبايل' : 'كمبيوتر') + '). الملفات الكبيرة بتخلي المتصفح يقع، فمش هنحاول. قصّ الملف، أو ارفع الصوت بس بدل الفيديو.'));
    return;
  }
  const started = performance.now();
  logLine('الملف: ' + file.name + ' — ' + fmtSize(file.size) + ' — ' + PROVIDERS[prov].label + ' / ' + state.model);

  const isAudio = /^audio\//.test(file.type) || /\.(mp3|m4a|wav|ogg|oga|opus|flac|aac|webm|aiff|aif)$/i.test(file.name);
  const lang = el.langSel.value || '';

  let chunks;   // [{blob, mime, startSec, endSec}]
  try {
    if (isAudio && file.size <= INLINE_AUDIO_MAX) {
      setProgress(6, 'بجهّز الملف…', 'ملف صوتي صغير — بيتبعت زي ما هو، من غير أي معالجة.');
      chunks = [{ blob: file, mime: file.type || 'audio/mpeg', startSec: 0, endSec: 0 }];
      logLine('مسار مباشر: الملف الصوتي بيتبعت كامل في طلب واحد.');
    } else {
      chunks = await prepareChunks(file, isAudio);
    }
  } catch (e) {
    failRun(e instanceof AppError ? e : new AppError('extract', 'حصلت مشكلة وأنا بجهّز الصوت: ' + (e && e.message ? e.message : e), { detail: String(e) }));
    return;
  }
  if (state.cancelled) { endRun(); el.progTitle.textContent = 'اتلغى'; return; }
  if (!chunks || !chunks.length) { failRun(new AppError('extract', 'مفيش صوت في الملف ده.')); return; }

  const totalSec = chunks[chunks.length - 1].endSec || state.duration;
  if (totalSec) logLine('المدة: ' + fmtClock(totalSec) + ' — ' + chunks.length + ' طلب.');
  setProgress(38, 'بفرّغ…', '');

  const all = [];
  for (let i = 0; i < chunks.length; i++) {
    if (state.cancelled) { endRun(); el.progTitle.textContent = 'اتلغى'; return; }
    const c = chunks[i];
    const base = 38 + (i / chunks.length) * 60;
    setProgress(base, 'بفرّغ ' + (i + 1) + ' من ' + chunks.length + '…', totalSec > 1800 ? 'المدة طويلة، فالتفريغ بيتم على أجزاء ورا بعض. سيب الصفحة مفتوحة.' : '');
    logLine('جزء ' + (i + 1) + '/' + chunks.length + (c.startSec ? ' — من ' + fmtClock(c.startSec) : '') + ' (' + fmtSize(c.blob.size) + ')');
    let res;
    try {
      res = await transcribeChunkWithRetry(c, { key, prov, model: state.model, language: lang }, (p) => {
        setProgress(base + (p * 60) / chunks.length, 'برفع ' + (i + 1) + ' من ' + chunks.length + ' — ' + Math.round(p * 100) + '%', '');
      }, i, chunks.length);
    } catch (e) {
      if (e && e.code === 'cancelled') { endRun(); el.progTitle.textContent = 'اتلغى'; return; }
      failRun(e); return;
    }
    if (res.language && !state.language) state.language = res.language;
    const segs = res.segments || [];
    for (const s of segs) {
      const text = (s.text || '').trim();
      if (!text) continue;
      all.push({ start: (c.startSec || 0) + Number(s.start || 0), end: (c.startSec || 0) + Number(s.end || s.start || 0), text });
    }
    logLine('  ✓ ' + segs.length + ' مقطع');
  }

  all.sort((a, b) => a.start - b.start);
  state.segments = all;
  state.text = all.map((s) => s.text).join('\n').trim();
  if (!state.duration && all.length) state.duration = all[all.length - 1].end;
  state.elapsed = (performance.now() - started) / 1000;

  setProgress(100, 'خلص', '');
  endRun();
  renderResult();
}

/* ---------------- تجهيز الصوت ---------------- */

async function prepareChunks(file, isAudio) {
  let pcm = null;
  const tryWebAudioFirst = isAudio || file.size <= 40 * 1024 * 1024;
  if (tryWebAudioFirst) {
    setProgress(4, 'بفك الصوت…', '');
    try { pcm = await decodeWithWebAudio(file); }
    catch (e) { logLine('فك الصوت في المتصفح مقلبش — هجرب مشغّل الصوت.'); }
  }
  if (!pcm) {
    try {
      pcm = await extractWithFfmpeg(file);
    } catch (e) {
      if (e && e.code === 'ffmpeg') {
        logLine('مشغّل الصوت مشتغلش — بحاول أفك الصوت من المتصفح مباشرة.');
        try { pcm = await decodeWithWebAudio(file); }
        catch (e2) { throw e; }
      } else throw e;
    }
  }
  if (!pcm || !pcm.length) throw new AppError('extract', 'مفيش صوت في الملف ده.');
  state.duration = pcm.length / SAMPLE_RATE;
  logLine('الصوت: ' + fmtClock(state.duration));

  // الملف الطويل محتاج ضغط، فبنجيب المشغّل لو لسه مش محمّل (أول مرة بس)
  if (!ffmpegInstance && state.duration > 600) {
    try { await getFfmpeg(); } catch (e) { logLine('مش قادر أحمّل مشغّل الضغط — هبعت WAV.'); }
  }

  const ranges = planChunks(pcm, WAV_CHUNK_SECONDS);
  logLine('هيتقسم ' + ranges.length + ' جزء.');
  const out = [];
  const useFfmpeg = !!ffmpegInstance;
  for (let i = 0; i < ranges.length; i++) {
    if (state.cancelled) throw new AppError('cancelled', 'اتلغى.');
    const r = ranges[i];
    const wav = pcmToWav(pcm.subarray(r.start, r.end));
    let blob = wav, mime = 'audio/wav';
    if (useFfmpeg) {
      try {
        const enc = await encodeCompressed(wav);
        blob = enc.blob; mime = enc.mime;
        if (i === 0) logLine('صيغة الإرسال: ' + enc.kind + ' — ' + fmtSize(blob.size));
      } catch (e) { logLine('ضغط الصوت مش متاح — هبعت WAV.'); }
    }
    out.push({ blob, mime, startSec: r.start / SAMPLE_RATE, endSec: r.end / SAMPLE_RATE });
    setProgress(10 + (i / ranges.length) * 25, 'بجهّز الجزء ' + (i + 1) + ' من ' + ranges.length + '…', '');
  }
  return out;
}

async function decodeWithWebAudio(file) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new AppError('decode', 'المتصفح ده مش بيدعم فك الصوت.');
  const buf = await file.arrayBuffer();
  const ctx = new AC();
  let decoded;
  try {
    decoded = await new Promise((res, rej) => {
      const p = ctx.decodeAudioData(buf, res, rej);
      if (p && p.then) p.then(res, rej);
    });
  } finally { try { await ctx.close(); } catch (_) {} }
  if (!decoded) throw new AppError('decode', 'مش قادر أفك الصوت.');
  const len = Math.ceil(decoded.duration * SAMPLE_RATE);
  const off = new OfflineAudioContext(1, Math.max(1, len), SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded; src.connect(off.destination); src.start(0);
  const rendered = await off.startRendering();
  return rendered.getChannelData(0).slice(0);
}

let ffmpegInstance = null;
function loadScript(src, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    const t = setTimeout(() => reject(new Error('timeout ' + src)), timeoutMs || 60000);
    s.onload = () => { clearTimeout(t); resolve(); };
    s.onerror = () => { clearTimeout(t); reject(new Error('failed ' + src)); };
    document.head.appendChild(s);
  });
}
async function getFfmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  setProgress(3, 'بنزّل مشغّل الصوت (32 ميجا، أول مرة بس)…', 'المتصفح بيحتفظ بيه بعد كده.');
  if (!window.FFmpegWASM) {
    try {
      await loadScript(VENDOR + 'ffmpeg.js');
      await loadScript(VENDOR + 'util.js');
    } catch (e) {
      throw new AppError('ffmpeg', 'مش قادر أحمّل مشغّل الصوت من الصفحة. جرّب تحديث الصفحة.');
    }
  }
  const { FFmpeg } = window.FFmpegWASM;
  const ff = new FFmpeg();
  try {
    // الملفات كلها من نفس النطاق (vendor/)، فالـ worker بيشتغل عادي من غير مشاكل النطاقات
    const abs = (f) => new URL(VENDOR + f, document.baseURI).href;
    await ff.load({
      coreURL: abs('ffmpeg-core.js'),
      wasmURL: abs('ffmpeg-core.wasm'),
    });
  } catch (e) {
    throw new AppError('ffmpeg', 'مشغّل الصوت مقلبش معايا (' + (e && e.message ? e.message : e) + '). جرّب تحديث الصفحة.');
  }
  ffmpegInstance = ff;
  return ff;
}

async function extractWithFfmpeg(file) {
  const ff = await getFfmpeg();
  const ext = ((file.name.match(/\.[A-Za-z0-9]{1,5}$/) || ['.bin'])[0]).toLowerCase();
  const inName = 'in' + ext;
  const outName = 'out.wav';
  setProgress(6, 'بنقرا الملف…', 'الملف بيتحمّل في ذاكرة المتصفح عشان نفك الصوت.');
  try {
    const { fetchFile } = window.FFmpegUtil;
    await ff.writeFile(inName, await fetchFile(file));
  } catch (e) {
    throw new AppError('toobig', 'المتصفح معندوش ذاكرة كافية للملف ده (' + fmtSize(file.size) + '). جرّب ملف أصغر أو صوت بس.');
  }
  const onProg = ({ progress }) => {
    if (typeof progress === 'number' && progress >= 0) {
      setProgress(8 + Math.min(1, progress) * 20, 'بنفصل الصوت من الفيديو… ' + Math.round(Math.min(1, progress) * 100) + '%', '');
    }
  };
  ff.on('progress', onProg);
  try {
    await ff.exec(['-i', inName, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'wav', outName]);
  } catch (e) {
    throw new AppError('extract', 'المشغّل معرفش يقرا الملف ده. ممكن يكون تالف أو مش فيديو/صوت.');
  } finally { try { ff.off('progress', onProg); } catch (_) {} }
  let data;
  try { data = await ff.readFile(outName); } catch (e) { throw new AppError('extract', 'مفيش صوت طلع من الملف ده.'); }
  try { await ff.deleteFile(inName); } catch (_) {}
  try { await ff.deleteFile(outName); } catch (_) {}
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const pcm = parseWavPcm(bytes);
  if (!pcm.length) throw new AppError('extract', 'الملف مفيهوش صوت.');
  return pcm;
}

const COMPRESS_ATTEMPTS = [
  { ext: 'mp3', mime: 'audio/mpeg', args: ['-b:a', '32k', '-f', 'mp3'] },
  { ext: 'flac', mime: 'audio/flac', args: ['-c:a', 'flac', '-compression_level', '8', '-f', 'flac'] },
];

async function encodeCompressed(wavBlob) {
  const ff = ffmpegInstance;
  if (!ff) throw new Error('no ffmpeg');
  const data = new Uint8Array(await wavBlob.arrayBuffer());
  await ff.writeFile('c.wav', data);
  try {
    for (const a of COMPRESS_ATTEMPTS) {
      const outName = 'c.' + a.ext;
      try {
        await ff.exec(['-i', 'c.wav', '-ac', '1', '-ar', '16000', ...a.args, outName]);
        const out = await ff.readFile(outName);
        if (out && out.length > 500) return { blob: new Blob([out], { type: a.mime }), mime: a.mime, kind: a.ext };
      } catch (e) {
        // المرمّز مش موجود في النسخة دي — بنجرب اللي بعده
      } finally {
        try { await ff.deleteFile(outName); } catch (_) {}
      }
    }
    throw new Error('no encoder');
  } finally {
    try { await ff.deleteFile('c.wav'); } catch (_) {}
  }
}

function parseWavPcm(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 44) throw new AppError('extract', 'الملف الصوتي قصير أوي.');
  let off = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (off + 8 <= u8.byteLength) {
    const id = String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    const size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') fmt = { format: dv.getUint16(off + 8, true), channels: dv.getUint16(off + 10, true), bits: dv.getUint16(off + 22, true) };
    else if (id === 'data') { dataOff = off + 8; dataLen = Math.min(size, u8.byteLength - dataOff); break; }
    off += 8 + size + (size % 2);
  }
  if (dataOff < 0 || !fmt) throw new AppError('extract', 'الملف الصوتي اللي طلع مش WAV سليم.');
  const { channels, bits, format } = fmt;
  const frames = Math.floor(dataLen / (channels * (bits / 8)));
  const out = new Float32Array(frames);
  if (bits === 16) for (let i = 0; i < frames; i++) out[i] = dv.getInt16(dataOff + i * 2 * channels, true) / 32768;
  else if (bits === 32 && format === 3) for (let i = 0; i < frames; i++) out[i] = dv.getFloat32(dataOff + i * 4 * channels, true);
  else if (bits === 8) for (let i = 0; i < frames; i++) out[i] = (dv.getUint8(dataOff + i * channels) - 128) / 128;
  else throw new AppError('extract', 'صيغة الصوت اللي طلعت مش مدعومة (' + bits + ' بت).');
  return out;
}

/* ---------------- التقطيع ---------------- */

function planChunks(pcm, chunkSeconds) {
  const total = pcm.length, target = chunkSeconds * SAMPLE_RATE, chunks = [];
  let start = 0, guard = 0;
  while (start < total && guard++ < 500) {
    let end = Math.min(total, start + target);
    if (end < total) end = quietCut(pcm, end, Math.round(2.5 * SAMPLE_RATE));
    if (end <= start) end = Math.min(total, start + target);
    chunks.push({ start, end });
    start = end;
  }
  return chunks;
}
function quietCut(pcm, center, windowSamples) {
  const win = Math.round(0.1 * SAMPLE_RATE);
  const from = Math.max(0, center - windowSamples);
  const to = Math.min(pcm.length - win, center + windowSamples);
  let best = center, bestRms = Infinity;
  for (let p = from; p <= to; p += win) {
    let sum = 0;
    for (let i = p; i < p + win; i += 4) sum += pcm[i] * pcm[i];
    const rms = Math.sqrt(sum / (win / 4));
    if (rms < bestRms) { bestRms = rms; best = p + Math.round(win / 2); }
  }
  return Math.min(pcm.length, best);
}
function pcmToWav(pcm) {
  const bytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = 0; i < pcm.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/* ---------------- التفريغ ---------------- */

async function transcribeChunkWithRetry(chunk, opts, onProgress, index, count) {
  let attempt = 0;
  for (;;) {
    if (state.cancelled) throw new AppError('cancelled', 'اتلغى.');
    attempt++;
    try {
      return opts.prov === 'gemini'
        ? await transcribeGemini(chunk, opts, onProgress)
        : await transcribeGroq(chunk, opts, onProgress);
    } catch (e) {
      if (e.code === 'cancelled' || e.code === 'auth' || e.code === 'badaudio') throw e;
      const maxTries = 3;
      if (attempt >= maxTries) {
        if (e.code === 'rate') throw new AppError('rate', 'وصلت لحد الاستخدام المجاني. الجزء ' + (index + 1) + ' من ' + count + ' مستني. استنى شوية وجرّب تاني — الأجزاء اللي خلصت مش هتتعاد.');
        if (e.code === 'net') throw new AppError('net', 'النت قطع ' + attempt + ' مرات وأنا برفع الجزء ' + (index + 1) + '. اتأكد من الاتصال وجرّب تاني.');
        throw e;
      }
      const wait = e.code === 'rate' ? Math.min(90, Math.max(5, e.retryAfter || 30)) : 2000 * attempt;
      logLine('  ! ' + (e.code === 'rate' ? 'حد الاستخدام — هستنى ' + wait + ' ثانية' : 'مشكلة مؤقتة (' + (e.code || 'net') + ') — بحاول تاني') + ' [' + attempt + '/' + maxTries + ']');
      setProgress(undefined, 'بحاول تاني (' + attempt + ' من ' + (maxTries - 1) + ')…', '');
      await sleep(e.code === 'rate' ? wait * 1000 : wait);
    }
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.onerror = () => reject(new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

function parseGoogleDuration(v) {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  let total = 0, m;
  const re = /(\d+(?:\.\d+)?)(h|m|s|ms)/g;
  while ((m = re.exec(s))) {
    const n = parseFloat(m[1]);
    total += m[2] === 'h' ? n * 3600 : m[2] === 'm' ? n * 60 : m[2] === 'ms' ? n / 1000 : n;
  }
  return total;
}

function wordsToSegments(words, offset) {
  const segs = [];
  let cur = null;
  for (const w of words) {
    const start = parseGoogleDuration(w.startOffset) + offset;
    const end = parseGoogleDuration(w.endOffset) + offset;
    const text = (w.word || '').trim();
    if (!text) continue;
    if (!cur) { cur = { start, end, text }; continue; }
    const gap = start - cur.end;
    const dur = end - cur.start;
    if (gap > 1.1 || dur > 12 || /[.!?؟]$/.test(cur.text)) {
      segs.push(cur);
      cur = { start, end, text };
    } else {
      cur.text += ' ' + text;
      cur.end = end;
    }
  }
  if (cur) segs.push(cur);
  return segs;
}

async function transcribeGemini(chunk, opts, onProgress) {
  const b64 = await blobToBase64(chunk.blob);
  if (b64.length > 26 * 1024 * 1024) throw new AppError('toolarge', 'الجزء الصوتي كبير على حد الطلب الواحد. ده مش المفروض يحصل — ابعتلي الرسالة دي.');
  const cfg = { wordTimestamp: true, mode: 'VERBATIM' };
  if (opts.language) cfg.languageCodes = [opts.language === 'ar' ? 'ar-EG' : opts.language];
  const body = {
    contents: [{ parts: [{ inlineData: { mimeType: chunk.mime || 'audio/wav', data: b64 } }] }],
    generationConfig: { audioTranscriptionConfig: cfg },
  };
  const url = GEMINI_BASE + '/models/' + encodeURIComponent(opts.model) + ':generateContent';
  const call = async (payload) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.key },
      body: JSON.stringify(payload),
    });
    const d = await r.json().catch(() => null);
    return { r, d };
  };
  onProgress && onProgress(0.5);
  let res, data;
  try { ({ r: res, d: data } = await call(body)); }
  catch (e) { throw new AppError('net', 'الاتصال قطع وأنا برفع.'); }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || '';
    if (res.status === 400 && /audioTranscriptionConfig|Unknown name|Invalid JSON payload|transcription/i.test(msg)) {
      logLine('إعدادات التفريغ مش مدعومة في النسخة دي — بعيد الطلب بشكل أبسط.');
      try { ({ r: res, d: data } = await call({ contents: body.contents })); }
      catch (e) { throw new AppError('net', 'الاتصال قطع وأنا برفع.'); }
    }
  }
  onProgress && onProgress(1);
  if (!res.ok) throw geminiError(res.status, data);
  const cand = data && data.candidates && data.candidates[0];
  if (!cand) throw new AppError('api', 'Gemini رجّع رد فاضي.', { detail: JSON.stringify(data).slice(0, 300) });
  const parts = (cand.content && cand.content.parts) || [];
  const words = [];
  let text = '', language = '';
  for (const p of parts) {
    const at = p.audioTranscription;
    if (at) {
      if (at.languageCode && !language) language = at.languageCode;
      if (Array.isArray(at.words) && at.words.length) words.push(...at.words);
      if (at.text) text += at.text;
    } else if (p.text) text += p.text;
  }
  const offset = chunk.startSec || 0;
  let segments = words.length ? wordsToSegments(words, offset) : [];
  if (!segments.length) {
    const clean = text.trim();
    if (clean) segments = [{ start: offset, end: offset + Math.max(1, (chunk.endSec || 0) - offset), text: clean }];
  }
  if (cand.finishReason === 'MAX_TOKENS') logLine('  ! الرد اتقطع عند حد الطول.');
  return { segments, language };
}

function geminiError(status, data) {
  const err = (data && data.error) || {};
  const msg = err.message || ('HTTP ' + status);
  const reason = (err.details && err.details[0] && err.details[0].reason) || err.status || '';
  if (status === 400 && /API key not valid|API_KEY_INVALID/i.test(msg + ' ' + reason)) return new AppError('auth', 'المفتاح مرفوض. راجع المفتاح في الكارت اللي فوق.', { detail: msg });
  if (status === 401 || status === 403) return new AppError('auth', 'المفتاح مرفوض أو الخدمة مش مفعّلة على المفتاح ده: ' + msg, { detail: msg });
  if (status === 429) return new AppError('rate', 'وصلت لحد الاستخدام المجاني.', { retryAfter: 45, detail: msg });
  if (status === 404) return new AppError('model', 'الموديل مش موجود على المفتاح ده: ' + msg, { detail: msg });
  if (status === 413) return new AppError('toolarge', 'الملف كبير على السيرفر: ' + msg, { detail: msg });
  if (status >= 500) return new AppError('server', 'سيرفر Gemini عنده مشكلة مؤقتة (' + status + ').', { detail: msg });
  return new AppError('api', 'Gemini رفض الطلب: ' + msg, { detail: msg });
}

function transcribeGroq(chunk, opts, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    const ext = (chunk.mime || '').includes('mp3') ? 'mp3' : (chunk.mime || '').includes('flac') ? 'flac' : (chunk.mime || '').includes('mp4') || (chunk.mime || '').includes('m4a') ? 'm4a' : 'wav';
    fd.append('file', chunk.blob, 'chunk.' + ext);
    fd.append('model', opts.model);
    fd.append('response_format', 'verbose_json');
    fd.append('timestamp_granularities[]', 'segment');
    fd.append('temperature', '0');
    if (opts.language) fd.append('language', opts.language);
    const xhr = new XMLHttpRequest();
    state.xhr = xhr;
    xhr.open('POST', GROQ_ENDPOINT, true);
    xhr.setRequestHeader('Authorization', 'Bearer ' + opts.key);
    xhr.responseType = 'text';
    xhr.timeout = 180000;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      state.xhr = null;
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300 && body) {
        const segs = (body.segments && body.segments.length)
          ? body.segments.map((s) => ({ start: s.start, end: s.end, text: s.text }))
          : [{ start: 0, end: body.duration || 0, text: body.text || '' }];
        resolve({ segments: segs, language: body.language || '' });
        return;
      }
      const detail = body && body.error ? (body.error.message || '') : (xhr.responseText || '').slice(0, 200);
      if (xhr.status === 401 || xhr.status === 403) reject(new AppError('auth', 'المفتاح مرفوض. راجع المفتاح في الكارت اللي فوق.', { detail }));
      else if (xhr.status === 413) reject(new AppError('toolarge', 'الجزء كبير على Groq.', { detail }));
      else if (xhr.status === 429) reject(new AppError('rate', 'وصلت لحد الاستخدام المجاني في Groq.', { retryAfter: parseInt(xhr.getResponseHeader('retry-after') || '30', 10) || 30, detail }));
      else if (xhr.status === 400 && /audio|decode|invalid/i.test(detail)) reject(new AppError('badaudio', 'Groq رفض الصوت: ' + detail, { detail }));
      else if (xhr.status >= 500) reject(new AppError('server', 'Groq عنده مشكلة مؤقتة (' + xhr.status + ').', { detail }));
      else reject(new AppError('api', 'Groq رد بخطأ ' + xhr.status + ': ' + detail, { detail }));
    };
    xhr.onerror = () => { state.xhr = null; reject(new AppError('net', 'الاتصال قطع وأنا برفع.')); };
    xhr.ontimeout = () => { state.xhr = null; reject(new AppError('net', 'الرفع خد وقت أطول من اللازم.')); };
    xhr.onabort = () => { state.xhr = null; reject(new AppError('cancelled', 'اتلغى.')); };
    xhr.send(fd);
  });
}

/* ---------------- العرض والتنزيل ---------------- */

function renderResult() {
  el.resultCard.hidden = false;
  const parts = [];
  if (state.language) parts.push('اللغة: ' + (state.language.startsWith('ar') ? 'عربي' : state.language));
  if (state.duration) parts.push(fmtClock(state.duration));
  parts.push(state.segments.length + ' مقطع');
  parts.push('خلص في ' + fmtClock(state.elapsed));
  el.resultMeta.textContent = parts.join(' · ');
  el.segments.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const s of state.segments) {
    const row = document.createElement('div');
    row.className = 'seg';
    const t = document.createElement('time');
    t.textContent = fmtClock(s.start);
    const p = document.createElement('p');
    p.textContent = s.text;
    row.appendChild(t); row.appendChild(p);
    frag.appendChild(row);
  }
  el.segments.appendChild(frag);
  el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const p2 = (n) => String(n).padStart(2, '0');
  return p2(h) + ':' + p2(m) + ':' + p2(s) + ',' + String(r).padStart(3, '0');
}
function buildSrt(segments) {
  return segments.map((s, i) => {
    const end = Math.max(s.end, s.start + 0.2);
    return (i + 1) + '\n' + srtTime(s.start) + ' --> ' + srtTime(end) + '\n' + s.text.replace(/\s+/g, ' ').trim() + '\n';
  }).join('\n');
}
function download(name, text, mime) {
  const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function baseName() {
  return (state.sourceName || 'transcript').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'transcript';
}

el.copyBtn.addEventListener('click', async () => {
  const text = state.text || state.segments.map((s) => s.text).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    el.copyBtn.textContent = 'اتنسخ ✓';
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); el.copyBtn.textContent = 'اتنسخ ✓'; } catch (e) { el.copyBtn.textContent = 'مش قادر أنسخ'; }
    ta.remove();
  }
  setTimeout(() => { el.copyBtn.textContent = 'انسخ النص'; }, 2200);
});
el.txtBtn.addEventListener('click', () => download(baseName() + '.txt', (state.text || '') + '\n', 'text/plain'));
el.srtBtn.addEventListener('click', () => download(baseName() + '.srt', buildSrt(state.segments), 'application/x-subrip'));
el.newBtn.addEventListener('click', () => {
  el.resultCard.hidden = true; el.progressCard.hidden = true;
  state.segments = []; state.text = '';
  el.inputMsg.hidden = true; el.urlInput.value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
el.cancelBtn.addEventListener('click', () => {
  state.cancelled = true;
  if (state.xhr) { try { state.xhr.abort(); } catch (_) {} }
  el.progTitle.textContent = 'بيتوقف…';
  el.cancelBtn.disabled = true;
});

/* ---------------- إقلاع ---------------- */

refreshKeyState();
loadPrefs();
if (el.modelSel.dataset.want) renderModels(state.provider, el.modelSel.dataset.want);
el.limDesktop.textContent = '300 ميجا';
el.limMobile.textContent = '120 ميجا';

window.__app = {
  state, handleFile, processFile, planChunks, pcmToWav, buildSrt, parseWavPcm,
  getKey, providerFor, wordsToSegments, parseGoogleDuration, MAX_BYTES, setProgress, getFfmpeg,
};
