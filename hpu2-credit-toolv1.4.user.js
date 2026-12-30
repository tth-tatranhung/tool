// ==UserScript==
// @name         HPU2 Credit Tool
// @namespace    https://github.com/tth-tatranhung/tool
// @version      1.4
// @description  Hang doi DK nhieu hoc phan/nhom du phong, doi nhom canh chi doc, chiu tai mang lag, circuit breaker va tu luu cau hinh tren cong HPU2
// @match        https://sinhvien.hpu2.edu.vn/sinhvien/dangkyhocphan/dangky*
// @updateURL    https://raw.githubusercontent.com/tth-tatranhung/tool/main/hpu2-credit-tool.user.js
// @downloadURL  https://raw.githubusercontent.com/tth-tatranhung/tool/main/hpu2-credit-tool.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const $ = window.jQuery || window.$;
  if (!$ || !$.ajax) {
    alert('Không tìm thấy jQuery của trang HPU2. Hãy mở đúng trang đăng ký học phần.');
    return;
  }

  // Cleanup ban cu neu chay lai
  if (typeof window.__hpu2ToolTeardown === 'function') {
    try { window.__hpu2ToolTeardown(); } catch (_) {}
  }
  const oldPanel = document.getElementById('hpu2-tool');
  if (oldPanel) oldPanel.remove();
  const oldStyle = document.getElementById('hpu2-tool-style');
  if (oldStyle) oldStyle.remove();

  const BASE = `${location.origin}/sinhvien/dangkyhocphan/dangky/`;
  const STORAGE_KEY = 'hpu2_credit_tool_v14_state';
  const ORIG_TITLE = document.title;

  const MIN_DELAY = 1200;
  const DEFAULT_DELAY = 2500;
  const DEFAULT_JITTER = 600;
  const DEFAULT_MAX_ROUNDS = 300;
  const MAX_BACKOFF_MS = 20000;
  const BASE_TIMEOUT_MS = 18000;
  const MAX_TIMEOUT_MS = 30000;
  const CIRCUIT_MAX_BLOCKS = 3;

  const state = {
    running: false,
    stopFlag: false,
    activeTab: 'doi',
    wide: false,
    autoWidened: false,
    tkbView: 'personal',
    hasPersonalTkb: false,
    hasGroupTkb: false,
    doiSubjects: [],
    doiGroups: [],
    doiQueue: [],
    dkCtdt: [],
    dkGroups: [],
    dkCurrentMeta: null,
    dkQueue: [],
    registeredCourses: [],
    swapGroups: [],
    thCache: {},
    lastHtml: '',
    lastHtmlLabel: '',
    serverOffsetMs: null,
    round: 0,
    lastLagAt: 0,
    sleepTimer: null,
    sleepResolve: null,
    wakeLock: null,
    swapDecisionResolver: null,
    doiDecisionResolver: null,
    dkPauseResolver: null,
    cachedIdSv: '',
  };

  // --- Helpers ---
  const enc = (v) => encodeURIComponent(String(v));
  const cleanText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const uid = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const clampInt = (v, min, max, fallback) => {
    const n = parseInt(v, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };

  function safeDecode(s) {
    if (!s) return '';
    let out = String(s);
    try { out = decodeURI(out); } catch (_) {}
    return cleanText(out.replace(/<br\s*\/?>/gi, ' | ').replace(/<[^>]*>/g, ' '));
  }

  function interruptSleep() {
    if (state.sleepTimer) {
      clearTimeout(state.sleepTimer);
      state.sleepTimer = null;
    }
    if (state.sleepResolve) {
      const fn = state.sleepResolve;
      state.sleepResolve = null;
      fn();
    }
  }

  function sleepInterruptible(ms) {
    if (state.stopFlag || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      state.sleepResolve = resolve;
      state.sleepTimer = setTimeout(() => {
        state.sleepTimer = null;
        state.sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  function detectIdSv() {
    const fromInput = ($('#id_sv').val() || '').trim();
    if (fromInput) {
      state.cachedIdSv = fromInput;
      return fromInput;
    }
    const nodes = document.querySelectorAll('input[id^="h_chonhp_"], [onclick*="~^~"], [onchange*="~^~"], a[href*="~^~"]');
    for (const n of nodes) {
      const s = `${n.value || ''} ${getActionAttr(n)}`;
      const m = s.match(/([^\s'"(,;&]+?)~\^~/);
      if (m && m[1]) {
        state.cachedIdSv = m[1].trim();
        return state.cachedIdSv;
      }
    }
    return state.cachedIdSv || '';
  }

  function maskSensitive(text) {
    const s = String(text || '');
    const chk = document.getElementById('ht-mask-log');
    if (chk && !chk.checked) return s;
    let out = s.replace(/([0-9]{4,})~\^~/g, '***~^~');
    const idSv = state.cachedIdSv || detectIdSv();
    if (idSv && idSv.length >= 4) {
      const escaped = idSv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(^|[^0-9A-Za-z_])${escaped}([^0-9A-Za-z_]|$)`, 'g'), '$1***$2');
    }
    return out;
  }

  function isLoginPageHtml(text) {
    const s = String(text || '');
    if (/<Result\b/i.test(s)) return false;
    return /type\s*=\s*["']password["']|name\s*=\s*["']?(?:txt_?user|username|password|matkhau)["']?/i.test(s);
  }

  function parseHtml(html) {
    let s = String(html || '').trim();
    if (/<tbody\b/i.test(s) && !/<table\b/i.test(s)) {
      s = `<table>${s}</table>`;
    } else if (/<tr\b/i.test(s) && !/<table\b/i.test(s)) {
      s = `<table><tbody>${s}</tbody></table>`;
    } else if (/<(td|th)\b/i.test(s) && !/<tr\b/i.test(s)) {
      s = `<table><tbody><tr>${s}</tr></tbody></table>`;
    }
    return new DOMParser().parseFromString(s, 'text/html');
  }

  function sanitizeToFragment(html) {
    const doc = parseHtml(html);
    doc.querySelectorAll('script, style, iframe, object, embed, link, meta').forEach((n) => n.remove());
    doc.querySelectorAll('*').forEach((n) => {
      n.removeAttribute('id');
      [...n.attributes].forEach((attr) => {
        const name = attr.name.toLowerCase();
        const val = String(attr.value || '');
        if (name.startsWith('on')) {
          n.removeAttribute(attr.name);
        } else if ((name === 'href' || name === 'src' || name === 'action') && /^\s*javascript:/i.test(val)) {
          n.removeAttribute(attr.name);
        }
      });
    });
    const frag = document.createDocumentFragment();
    [...doc.body.childNodes].forEach((child) => frag.appendChild(document.importNode(child, true)));
    return frag;
  }

  function getActionAttr(node) {
    if (!node) return '';
    return `${node.getAttribute('onclick') || ''} ${node.getAttribute('onchange') || ''} ${node.getAttribute('href') || ''}`;
  }

  function setLastHtml(html, label) {
    state.lastHtml = String(html || '');
    state.lastHtmlLabel = label || '';
  }

  function updateServerOffset(jqXHR) {
    try {
      const dateHdr = jqXHR && jqXHR.getResponseHeader && jqXHR.getResponseHeader('Date');
      if (dateHdr) {
        const svTime = Date.parse(dateHdr);
        if (!Number.isNaN(svTime)) {
          state.serverOffsetMs = svTime - Date.now();
          updateClockHint();
        }
      }
    } catch (_) {}
  }

  function parseRetryAfterMs(jqXHR) {
    try {
      const raw = jqXHR && jqXHR.getResponseHeader && jqXHR.getResponseHeader('Retry-After');
      if (!raw) return 0;
      const secs = Number(raw);
      if (!Number.isNaN(secs) && secs > 0) {
        return Math.min(120000, Math.max(5000, Math.round(secs * 1000)));
      }
      const dateMs = Date.parse(raw);
      if (!Number.isNaN(dateMs)) {
        return Math.min(120000, Math.max(5000, dateMs - Date.now()));
      }
    } catch (_) {}
    return 0;
  }

  function getAdaptiveTimeout(errCount = 0) {
    if (errCount >= 4) return MAX_TIMEOUT_MS;
    if (errCount >= 2) return 25000;
    return BASE_TIMEOUT_MS;
  }

  function buildAjaxError(path, jqXHR, textStatus, errorThrown) {
    const respText = (jqXHR && jqXHR.responseText) || '';
    if (respText) setLastHtml(respText, `error:${path}`);
    const status = (jqXHR && jqXHR.status) || 0;
    const isParserErr = textStatus === 'parsererror';
    const isSessionLost = isParserErr && isLoginPageHtml(respText);
    const isOverloadHtml = isParserErr && !isSessionLost;
    const isRateLimit = status === 429 || status === 403;
    const isTransient = (
      isOverloadHtml ||
      isRateLimit ||
      textStatus === 'timeout' ||
      status === 0 ||
      (status >= 500 && status <= 504)
    );
    const label = isOverloadHtml
      ? `Server trả HTML quá tải/lỗi (${status || '200'})`
      : `${textStatus || 'Lỗi mạng'}${status ? ` (${status})` : ''}${errorThrown ? ': ' + errorThrown : ''}`;
    const err = new Error(label);
    err.status = status;
    err.textStatus = textStatus || '';
    err.isSessionLost = isSessionLost;
    err.isOverloadHtml = isOverloadHtml;
    err.isRateLimit = isRateLimit;
    err.isTransient = isTransient;
    err.retryAfterMs = isRateLimit ? parseRetryAfterMs(jqXHR) : 0;
    if (isTransient) state.lastLagAt = Date.now();
    return err;
  }

  function ajaxPost(path, dataStr, timeout = BASE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      $.ajax({
        type: 'POST',
        url: BASE + path,
        data: dataStr,
        dataType: 'xml',
        timeout,
        success: function (xml, _status, jqXHR) {
          updateServerOffset(jqXHR);
          resolve({ xml, jqXHR });
        },
        error: function (jqXHR, textStatus, errorThrown) {
          reject(buildAjaxError(path, jqXHR, textStatus, errorThrown));
        },
      });
    });
  }

  function ajaxPostText(path, dataStr, timeout = BASE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      $.ajax({
        type: 'POST',
        url: BASE + path,
        data: dataStr,
        dataType: 'text',
        timeout,
        success: function (text, _status, jqXHR) {
          updateServerOffset(jqXHR);
          resolve(String(text || ''));
        },
        error: function (jqXHR, textStatus, errorThrown) {
          reject(buildAjaxError(path, jqXHR, textStatus, errorThrown));
        },
      });
    });
  }

  async function retryReadAjax(fn, label, maxAttempts = 3) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (state.stopFlag) throw new Error('Đã dừng');
      try {
        return await fn(getAdaptiveTimeout(attempt - 1));
      } catch (e) {
        lastErr = e;
        if (e.isSessionLost || !e.isTransient || attempt === maxAttempts) throw e;
        const waitMs = Math.max(e.retryAfterMs || 0, 1500 * attempt + Math.floor(Math.random() * 600));
        logMsg(`[${label}] Lỗi tạm (${e.message}) — thử lại ${attempt + 1}/${maxAttempts} sau ${(waitMs / 1000).toFixed(1)}s...`, 'warn');
        await sleepInterruptible(waitMs);
      }
    }
    throw lastErr;
  }

  async function syncServerClock() {
    logMsg('Đang đồng bộ giờ với server HPU2...');
    try {
      const resp = await fetch(location.pathname + location.search, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' });
      const dateHdr = resp.headers && resp.headers.get('Date');
      if (dateHdr) {
        const svTime = Date.parse(dateHdr);
        if (!Number.isNaN(svTime)) {
          state.serverOffsetMs = svTime - Date.now();
          updateClockHint();
          logMsg(`Đã đồng bộ giờ server (lệch ${(state.serverOffsetMs / 1000).toFixed(1)}s).`, 'ok');
          return;
        }
      }
      logMsg('Header Date không khả dụng — sẽ đo tự động ở lần tải nhóm đầu tiên.', 'warn');
    } catch (e) {
      logMsg(`Không đồng bộ được giờ: ${e.message}`, 'warn');
    }
  }

  function serializeFrmMainWithMonHoc(idMonHoc) {
    const frm = document.forms.frmMain || document.getElementsByName('frmMain')[0];
    const params = [];
    let hasMonHoc = false;
    if (frm) {
      $(frm).serializeArray().forEach((p) => {
        if (p.name === 'h_monhoc') {
          params.push(`${enc(p.name)}=${enc(idMonHoc)}`);
          hasMonHoc = true;
        } else if (p.name === 'error' || p.name === 'success') {
          // bo qua thong bao cu
        } else {
          params.push(`${enc(p.name)}=${enc(p.value)}`);
        }
      });
    }
    if (!hasMonHoc) params.push(`h_monhoc=${enc(idMonHoc)}`);
    return params.join('&');
  }

  function playTones(freqs, step = 0.16, vol = 0.15) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      freqs.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(vol, ctx.currentTime + idx * step);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * step + step + 0.08);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + idx * step);
        osc.stop(ctx.currentTime + idx * step + step + 0.1);
      });
    } catch (_) {}
  }

  const beepSuccess = () => playTones([660, 880, 1100], 0.16, 0.15);
  const beepAlarm = () => playTones([440, 330, 440, 330], 0.18, 0.18);

  async function requestWakeLock() {
    const chk = document.getElementById('ht-wakelock');
    if (!chk || !chk.checked || !navigator.wakeLock || !navigator.wakeLock.request) return;
    try {
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    } catch (_) {}
  }

  function releaseWakeLock() {
    if (state.wakeLock && typeof state.wakeLock.release === 'function') {
      state.wakeLock.release().catch(() => {});
    }
    state.wakeLock = null;
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.setAttribute('style', v);
      else if (k === 'value') node.value = String(v);
      else if (k === 'checked' || k === 'disabled' || k === 'selected') node[k] = Boolean(v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, String(v));
    });
    (Array.isArray(children) ? children : [children]).forEach((c) => {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function logMsg(msg, type = 'info') {
    const logBox = document.getElementById('ht-log');
    if (!logBox) return;
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const colors = { info: '#cbd5e1', ok: '#4ade80', warn: '#fbbf24', err: '#f87171' };
    const line = el('div', {
      class: 'ht-log-line',
      style: `color:${colors[type] || colors.info}`,
      text: `[${ts}] ${maskSensitive(msg)}`,
    });
    logBox.appendChild(line);
    while (logBox.children.length > 260) logBox.removeChild(logBox.firstChild);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function logHtmlDebug(label, html) {
    const doc = parseHtml(html);
    const trCount = doc.querySelectorAll('tr').length;
    const inputCount = doc.querySelectorAll('input').length;
    const radioCount = doc.querySelectorAll('input[type="radio"]').length;
    const actionNodes = [...doc.querySelectorAll('[onclick], [onchange], a[href*="javascript"]')];
    const doinhomCount = actionNodes.filter((n) => /doinhom\s*\(/i.test(getActionAttr(n))).length;
    const tkbCount = actionNodes.filter((n) => /chonnhomxemtkb\s*\(/i.test(getActionAttr(n))).length;
    const fnSet = new Set();
    actionNodes.forEach((n) => {
      const m = getActionAttr(n).match(/([a-zA-Z0-9_]+)\s*\(/);
      if (m && m[1] !== 'javascript') fnSet.add(m[1]);
    });
    logMsg(`[Debug ${label}] len=${String(html || '').length}, tr=${trCount}, input=${inputCount} (radio=${radioCount}), doinhom=${doinhomCount}, tkb=${tkbCount}`, 'warn');
    if (fnSet.size) logMsg(`[Các hàm] ${[...fnSet].slice(0, 10).join(', ')}`, 'warn');
  }

  function updateClockHint() {
    const hint = document.getElementById('ht-clock-hint');
    if (!hint) return;
    if (state.serverOffsetMs === null) {
      hint.textContent = 'Lệch giờ: chưa đo';
    } else {
      const sec = (state.serverOffsetMs / 1000).toFixed(1);
      hint.textContent = `Lệch giờ: ${Number(sec) >= 0 ? '+' : ''}${sec}s`;
    }
  }

  function updateNetHint() {
    const hint = document.getElementById('ht-net-hint');
    if (!hint) return;
    if (navigator.onLine) {
      hint.textContent = 'Mạng: Online';
      hint.style.color = '#4ade80';
    } else {
      hint.textContent = 'Mạng: MẤT KẾT NỐI';
      hint.style.color = '#f87171';
    }
  }

  function setStatus(text) {
    const status = document.getElementById('ht-status');
    if (status) status.textContent = text;
  }

  function setRunningUI(running, statusText) {
    state.running = running;
    setStatus(statusText || (running ? 'Đang chạy...' : 'Sẵn sàng'));
    const startBtn = document.getElementById('ht-start');
    const stopBtn = document.getElementById('ht-stop');
    if (startBtn) startBtn.disabled = running;
    if (stopBtn) stopBtn.disabled = !running;
  }

  function setWide(wide, isAuto = false) {
    state.wide = Boolean(wide);
    state.autoWidened = state.wide && isAuto;
    panel.classList.toggle('ht-wide', state.wide);
    const btn = document.getElementById('ht-btn-wide');
    if (btn) btn.textContent = state.wide ? '⤡' : '⤢';
    requestAnimationFrame(() => {
      if (panel.style.left && panel.style.left !== 'auto') {
        const rect = panel.getBoundingClientRect();
        if (rect.right > window.innerWidth - 10) {
          panel.style.left = Math.max(8, window.innerWidth - rect.width - 10) + 'px';
        }
      }
    });
  }

  function getDelayMs() {
    const input = document.getElementById('ht-delay');
    const val = clampInt(input && input.value, MIN_DELAY, 60000, DEFAULT_DELAY);
    if (input) input.value = String(val);
    return val;
  }

  function getJitterMs() {
    const input = document.getElementById('ht-jitter');
    const val = clampInt(input && input.value, 0, 15000, DEFAULT_JITTER);
    if (input) input.value = String(val);
    return val;
  }

  function getMaxRounds() {
    const input = document.getElementById('ht-max-rounds');
    const val = clampInt(input && input.value, 0, 5000, DEFAULT_MAX_ROUNDS);
    if (input) input.value = String(val);
    return val;
  }

  function computeNextDelay(errCount, forcedMs = 0) {
    const base = getDelayMs();
    const jitter = getJitterMs();
    const extra = jitter > 0 ? Math.floor(Math.random() * (jitter + 1)) : 0;
    const backoff = errCount > 0
      ? Math.min(MAX_BACKOFF_MS, Math.round(base * Math.pow(1.5, Math.min(errCount, 6)))) + extra
      : base + extra;
    return Math.max(backoff, forcedMs || 0);
  }

  async function waitIfOffline() {
    if (navigator.onLine) return true;
    logMsg('Phát hiện mất kết nối mạng — tạm dừng chờ có mạng lại...', 'err');
    setStatus('Mất mạng — chờ kết nối...');
    updateNetHint();
    while (!navigator.onLine && !state.stopFlag) {
      await sleepInterruptible(1000);
    }
    updateNetHint();
    if (state.stopFlag) return false;
    logMsg('Đã có mạng trở lại — chờ ổn định 2s rồi tiếp tục.', 'ok');
    await sleepInterruptible(2000);
    return !state.stopFlag;
  }

  async function waitUntilScheduled() {
    const raw = (document.getElementById('ht-time').value || '').trim();
    if (!raw) return true;
    const m = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) {
      logMsg('Định dạng giờ hẹn không hợp lệ (dùng HH:MM:SS, ví dụ 08:00:00).', 'err');
      return false;
    }
    const h = Number(m[1]), min = Number(m[2]), s = Number(m[3] || 0);
    if (h > 23 || min > 59 || s > 59) {
      logMsg('Giờ hẹn vượt quá giới hạn 23:59:59.', 'err');
      return false;
    }
    const offset = state.serverOffsetMs || 0;
    const nowServer = () => Date.now() + offset;
    const target = new Date(nowServer());
    target.setHours(h, min, s, 0);
    if (target.getTime() < nowServer()) {
      logMsg(`Giờ ${raw} đã qua. Hãy nhập giờ lớn hơn hiện tại hoặc để trống để chạy ngay.`, 'err');
      return false;
    }

    logMsg(`Đang chờ tới ${raw} (theo ${state.serverOffsetMs !== null ? 'giờ server' : 'giờ máy'})...`, 'warn');
    while (!state.stopFlag) {
      const remain = target.getTime() - nowServer();
      if (remain <= 0) return true;
      setStatus(`Chờ mở: ${Math.ceil(remain / 1000)}s`);
      await sleepInterruptible(Math.min(250, remain));
    }
    return false;
  }

  async function handleRateLimitCircuit(err, blockCountRef) {
    blockCountRef.count += 1;
    const n = blockCountRef.count;
    if (n >= CIRCUIT_MAX_BLOCKS) {
      beepAlarm();
      document.title = '[CẢNH BÁO!] Bị chặn 429/403';
      logMsg(`CẦU DAO NGẮT: Gặp lỗi ${err.status} (${err.message}) ${n} lần liên tiếp — tool TỰ DỪNG để bảo vệ tài khoản/IP. Hãy nghỉ ít phút và kiểm tra web bằng tay.`, 'err');
      return true;
    }
    const baseCooldown = n === 1 ? 30000 : 60000;
    const waitMs = Math.max(baseCooldown, err.retryAfterMs || 0);
    logMsg(`Gặp lỗi ${err.status} (lần ${n}/${CIRCUIT_MAX_BLOCKS}) — tạm nghỉ ${Math.ceil(waitMs / 1000)}s để hạ tải...`, 'err');
    let remain = waitMs;
    while (remain > 0 && !state.stopFlag) {
      setStatus(`Hạ tải (${err.status}): ${Math.ceil(remain / 1000)}s`);
      const step = Math.min(1000, remain);
      await sleepInterruptible(step);
      remain -= step;
    }
    return false;
  }

  function resolveParamFromCode(raw) {
    const v = cleanText(raw);
    if (!v) return '';
    if (v.includes('~^~')) return v;
    const idSv = detectIdSv();
    if (!idSv) return '';
    return `${idSv}~^~${v}`;
  }

  // --- Persistence (localStorage) ---
  function sanitizeQueueCourse(c) {
    if (!c || typeof c !== 'object') return null;
    const groups = Array.isArray(c.groups)
      ? c.groups.slice(0, 30).map((g) => ({
          id: String(g.id || '').slice(0, 200),
          info: String(g.info || '').slice(0, 180),
          tkbId: String(g.tkbId || '').slice(0, 200),
          status: g.status === 'done' || g.status === 'skipped' || g.status === 'skip_th' ? g.status : 'pending',
          note: String(g.note || '').slice(0, 120),
        })).filter((g) => g.id)
      : [];
    if (!groups.length) return null;
    return {
      uid: String(c.uid || uid('dk')).slice(0, 40),
      code: String(c.code || '').slice(0, 60),
      param: String(c.param || '').slice(0, 200),
      name: String(c.name || c.code || 'Học phần').slice(0, 120),
      groups,
      cursor: clampInt(c.cursor, 0, 1000, 0),
      status: c.status === 'done' || c.status === 'skipped' ? c.status : 'pending',
      note: String(c.note || '').slice(0, 140),
    };
  }

  function sanitizeQueueDoi(d) {
    if (!d || typeof d !== 'object') return null;
    const groups = Array.isArray(d.groups)
      ? d.groups.slice(0, 30).map((g) => ({
          monhoc: String(g.monhoc || '').slice(0, 120),
          nhom: String(g.nhom || '').slice(0, 40),
          info: String(g.info || '').slice(0, 180),
          tkbId: String(g.tkbId || '').slice(0, 200),
          fromTkb: Boolean(g.fromTkb),
          status: g.status === 'done' || g.status === 'skipped' || g.status === 'skip_th' ? g.status : 'pending',
          note: String(g.note || '').slice(0, 120),
        })).filter((g) => g.monhoc && g.nhom)
      : [];
    if (!groups.length) return null;
    return {
      uid: String(d.uid || uid('doi')).slice(0, 40),
      subjectId: String(d.subjectId || '').slice(0, 160),
      subjectName: String(d.subjectName || 'Học phần').slice(0, 120),
      groups,
      cursor: clampInt(d.cursor, 0, 1000, 0),
      status: d.status === 'done' || d.status === 'skipped' ? d.status : 'pending',
      note: String(d.note || '').slice(0, 140),
    };
  }

  function saveState() {
    try {
      const payload = {
        v: '1.4',
        dkQueue: state.dkQueue,
        doiQueue: state.doiQueue,
        settings: {
          delay: getDelayMs(),
          jitter: getJitterMs(),
          maxRounds: getMaxRounds(),
          time: (document.getElementById('ht-time')?.value || '').trim(),
          checkTh: Boolean(document.getElementById('ht-check-th')?.checked),
          wakeLock: Boolean(document.getElementById('ht-wakelock')?.checked),
          maskLog: Boolean(document.getElementById('ht-mask-log')?.checked),
          doiMode: document.getElementById('ht-doi-mode')?.value || 'readonly_alarm',
          dkOrder: document.getElementById('ht-dk-order')?.value || 'round_robin',
          dkPauseEach: Boolean(document.getElementById('ht-dk-pause-each')?.checked),
          swapDetect: document.getElementById('ht-swap-detect')?.value || 'auto',
          swapParam: (document.getElementById('ht-swap-param')?.value || '').trim(),
          swapKey: (document.getElementById('ht-swap-target-key')?.value || '').trim(),
          swapManual: (document.getElementById('ht-swap-target-manual')?.value || '').trim(),
          swapRollback: (document.getElementById('ht-swap-rollback')?.value || '').trim(),
          swapFull: (document.getElementById('ht-swap-custom-full')?.value || '').trim(),
        },
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (_) {}
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return;
      if (Array.isArray(data.dkQueue)) {
        state.dkQueue = data.dkQueue.map(sanitizeQueueCourse).filter(Boolean);
      }
      if (Array.isArray(data.doiQueue)) {
        state.doiQueue = data.doiQueue.map(sanitizeQueueDoi).filter(Boolean);
      }
      const s = data.settings || {};
      const setVal = (id, v) => { const n = document.getElementById(id); if (n && v !== undefined && v !== null) n.value = String(v); };
      const setChk = (id, v) => { const n = document.getElementById(id); if (n && typeof v === 'boolean') n.checked = v; };
      setVal('ht-delay', clampInt(s.delay, MIN_DELAY, 60000, DEFAULT_DELAY));
      setVal('ht-jitter', clampInt(s.jitter, 0, 15000, DEFAULT_JITTER));
      setVal('ht-max-rounds', clampInt(s.maxRounds, 0, 5000, DEFAULT_MAX_ROUNDS));
      setVal('ht-time', s.time || '');
      setChk('ht-check-th', s.checkTh);
      setChk('ht-wakelock', s.wakeLock);
      setChk('ht-mask-log', s.maskLog);
      if (['readonly_alarm', 'readonly_once', 'direct'].includes(s.doiMode)) setVal('ht-doi-mode', s.doiMode);
      if (['round_robin', 'sequential'].includes(s.dkOrder)) setVal('ht-dk-order', s.dkOrder);
      setChk('ht-dk-pause-each', s.dkPauseEach);
      if (['auto', 'btn_appear', 'probe_dk'].includes(s.swapDetect)) setVal('ht-swap-detect', s.swapDetect);
      setVal('ht-swap-param', s.swapParam || '');
      setVal('ht-swap-target-key', s.swapKey || '');
      setVal('ht-swap-target-manual', s.swapManual || '');
      setVal('ht-swap-rollback', s.swapRollback || '');
      setVal('ht-swap-custom-full', s.swapFull || '');
      if (state.dkQueue.length || state.doiQueue.length) {
        logMsg(`Đã khôi phục hàng đợi từ lần trước (${state.doiQueue.length} môn Đổi nhóm, ${state.dkQueue.length} môn ĐK mới).`, 'ok');
      }
    } catch (_) {}
  }

  function clearSavedData() {
    if (!confirm('Xóa toàn bộ hàng đợi và cài đặt đã lưu trong trình duyệt?')) return;
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    state.dkQueue = [];
    state.doiQueue = [];
    state.thCache = {};
    renderDkQueue();
    renderDoiQueue();
    logMsg('Đã xóa dữ liệu lưu cục bộ.', 'warn');
  }

  // --- Shared Seat Row Analyzer ---
  function expandRowCells(tr) {
    const out = [];
    [...tr.children].forEach((cell) => {
      const span = Math.max(1, parseInt(cell.getAttribute('colspan'), 10) || 1);
      const txt = cleanText(cell.textContent);
      for (let k = 0; k < span; k++) out.push(txt);
    });
    return out;
  }

  function analyzeSeatInRow(row) {
    if (!row) return { open: null, reason: 'Không có dòng' };
    const rowText = cleanText(row.textContent);
    if (/hết\s*sĩ\s*số|hết\s*chỗ|đã\s*đầy/i.test(rowText)) {
      return { open: false, rowText, reason: 'Dòng ghi Hết sĩ số / Đã đầy' };
    }

    const table = row.closest('table');
    const cells = expandRowCells(row);
    let colRem = -1, colCap = -1, colReg = -1;
    if (table) {
      const seen = new Set();
      const headerRows = [...table.querySelectorAll('thead tr, tr')].filter((r) => {
        if (seen.has(r) || r === row || r.querySelector('tr')) return false;
        seen.add(r);
        return true;
      }).slice(0, 5);
      for (const r of headerRows) {
        const hCells = expandRowCells(r);
        let hit = false;
        hCells.forEach((h, idx) => {
          if (/còn\s*lại|\bcòn\b|chỗ\s*trống|sl\s*cl/i.test(h)) { colRem = idx; hit = true; }
          else if (/đã\s*đk|đã\s*đăng\s*ký|đã\s*chọn/i.test(h)) { colReg = idx; hit = true; }
          else if (/sĩ\s*số|tối\s*đa|chỉ\s*tiêu|cho\s*phép/i.test(h)) { colCap = idx; hit = true; }
        });
        if (hit) break;
      }
    }

    if (colRem >= 0 && cells[colRem] !== undefined) {
      const m = cells[colRem].match(/(-?\d+)/);
      if (m) {
        const rem = Number(m[1]);
        return { open: rem > 0, rowText, reason: `Cột Còn lại = ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})` };
      }
    }

    if (colCap >= 0 && colReg >= 0 && cells[colCap] !== undefined && cells[colReg] !== undefined) {
      const mCap = cells[colCap].match(/(\d+)/);
      const mReg = cells[colReg].match(/(\d+)/);
      if (mCap && mReg) {
        const cap = Number(mCap[1]);
        const reg = Number(mReg[1]);
        const rem = cap - reg;
        return { open: rem > 0, rowText, reason: `Đã ĐK ${reg}/${cap} → còn ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})` };
      }
    }

    for (const c of cells) {
      const m = c.match(/^(\d{1,3})\s*\/\s*(\d{1,3})$/);
      if (m) {
        const reg = Number(m[1]);
        const cap = Number(m[2]);
        if (cap >= 5 && cap <= 500 && reg <= cap) {
          const rem = cap - reg;
          return { open: rem > 0, rowText, reason: `Ô sĩ số ${reg}/${cap} → còn ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})` };
        }
      }
    }

    return { open: null, rowText, reason: 'Không đọc được cột sĩ số/còn lại' };
  }

  // --- Parsers ---
  function extractTkbIdFromRow(tr) {
    if (!tr) return '';
    let tkbId = '';
    tr.querySelectorAll('[onclick], [onchange], a[href*="chonnhomxemtkb"]').forEach((n) => {
      if (tkbId) return;
      const m = getActionAttr(n).match(/chonnhomxemtkb\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
      if (m) tkbId = m[2].trim();
    });
    return tkbId;
  }

  function suggestMatchKey(tr, fallback) {
    if (tr) {
      const tds = tr.querySelectorAll('td');
      for (let i = 0; i < Math.min(tds.length, 4); i++) {
        const t = cleanText(tds[i].textContent);
        if (t && t.length >= 2 && t.length <= 32 && !/^\d{1,2}$/.test(t)) return t;
      }
      const txt = cleanText(tr.textContent);
      if (txt) return txt.slice(0, 28);
    }
    return String(fallback || '').slice(0, 28);
  }

  function isNodeDisabled(node) {
    return Boolean(
      node && (
        node.disabled ||
        node.hasAttribute('disabled') ||
        /\bdisabled\b/i.test(node.className || '')
      )
    );
  }

  function scanPageDoiNhom() {
    const found = new Map();
    document.querySelectorAll('[onclick], [onchange], a[href*="chondoinhom"]').forEach((node) => {
      if (node.closest('#hpu2-tool')) return;
      const m = getActionAttr(node).match(/chondoinhom\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
      if (!m) return;
      const id = m[2].trim();
      if (found.has(id)) return;
      const tr = node.closest('tr');
      let label = id;
      if (tr) {
        const tds = tr.querySelectorAll('td');
        if (tds.length >= 3) {
          label = cleanText(`${tds[1].textContent} - ${tds[2].textContent}`);
        } else {
          label = cleanText(tr.textContent).slice(0, 80);
        }
      }
      found.set(id, { id, label });
    });
    state.doiSubjects = [...found.values()];
    const sel = document.getElementById('ht-doi-subject');
    if (sel) {
      sel.innerHTML = '';
      if (!state.doiSubjects.length) {
        sel.appendChild(el('option', { value: '', text: '-- Không tìm thấy nút Đổi nhóm trên trang --' }));
      } else {
        state.doiSubjects.forEach((s) => sel.appendChild(el('option', { value: s.id, text: s.label })));
      }
    }
    logMsg(`Đã quét ${state.doiSubjects.length} môn có thể đổi nhóm trên trang.`, state.doiSubjects.length ? 'ok' : 'warn');
  }

  function scanPageRegisteredCourses() {
    const found = new Map();
    document.querySelectorAll('[onclick], a[href*="xoa"]').forEach((node) => {
      if (node.closest('#hpu2-tool')) return;
      const m = getActionAttr(node).match(/(?:^|[^a-zA-Z0-9_])xoa\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
      if (!m) return;
      const delId = m[2].trim();
      if (found.has(delId)) return;
      const tr = node.closest('tr');
      let label = delId;
      let unconfirmId = '';
      let isConfirmed = false;
      if (tr) {
        const tds = tr.querySelectorAll('td');
        if (tds.length >= 3) {
          label = cleanText(`${tds[1].textContent} - ${tds[2].textContent}`);
        } else {
          label = cleanText(tr.textContent).slice(0, 80);
        }
        tr.querySelectorAll('[onclick], a[href*="chonxoaxacnhandangky"]').forEach((n) => {
          const um = getActionAttr(n).match(/chonxoaxacnhandangky\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
          if (um) {
            unconfirmId = um[2].trim();
            isConfirmed = true;
          }
        });
      }
      found.set(delId, { delId, label, unconfirmId, isConfirmed });
    });
    state.registeredCourses = [...found.values()];
    const sel = document.getElementById('ht-swap-old');
    if (sel) {
      sel.innerHTML = '';
      if (!state.registeredCourses.length) {
        sel.appendChild(el('option', { value: '', text: '-- Không tìm thấy nút Xóa HP trên trang --' }));
      } else {
        state.registeredCourses.forEach((c, idx) => {
          const tag = c.isConfirmed ? ' [Đã XN]' : ' [Chưa XN]';
          sel.appendChild(el('option', { value: String(idx), text: `${c.label}${tag}` }));
        });
      }
    }
    logMsg(`Đã quét ${state.registeredCourses.length} học phần có thể xóa trên trang.`, state.registeredCourses.length ? 'ok' : 'warn');
  }

  function normNhom(nhom) {
    return String(nhom || '').trim().replace(/^0+(?=\d)/, '');
  }

  function parseDoiNhomGroups(html, fallbackSubjectId = '') {
    const doc = parseHtml(html);
    const found = new Map();
    let detectedMonHoc = '';

    doc.querySelectorAll('[onclick], [onchange], a[href*="doinhom"]').forEach((node) => {
      const m = getActionAttr(node).match(/doinhom\s*\(\s*(['"]?)([^,'"\)]+)\1\s*,\s*(['"]?)([^,'"\)]+)\3\s*\)/i);
      if (!m) return;
      const monhoc = m[2].trim();
      const nhom = m[4].trim();
      if (!detectedMonHoc) detectedMonHoc = monhoc;
      const key = `${monhoc}||${nhom}`;
      if (found.has(key)) return;
      const tr = node.closest('tr');
      const info = tr ? cleanText(tr.textContent).slice(0, 140) : `Nhóm ${nhom}`;
      const tkbId = extractTkbIdFromRow(tr);
      found.set(key, { monhoc, nhom, info, tkbId, fromTkb: false, disabled: isNodeDisabled(node) });
    });

    const seenNhom = new Set([...found.values()].map((g) => normNhom(g.nhom)));
    doc.querySelectorAll('[onclick], [onchange], a[href*="chonnhomxemtkb"]').forEach((node) => {
      const m = getActionAttr(node).match(/chonnhomxemtkb\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
      if (!m) return;
      const tkbId = m[2].trim();
      const parts = tkbId.split('~^~');
      if (parts.length < 3) return;
      const nhom = parts[2].trim();
      const nhomN = normNhom(nhom);
      if (!nhom || seenNhom.has(nhomN)) return;
      seenNhom.add(nhomN);

      const monhoc = detectedMonHoc || parts[1].trim() || String(fallbackSubjectId || '').trim();
      if (!monhoc) return;
      const key = `${monhoc}||${nhom}`;
      if (found.has(key)) return;
      const tr = node.closest('tr');
      const info = tr ? cleanText(tr.textContent).slice(0, 140) : `Nhóm ${nhom}`;
      found.set(key, { monhoc, nhom, info, tkbId, fromTkb: true, disabled: true });
    });

    const groups = [...found.values()].sort((a, b) => a.nhom.localeCompare(b.nhom, 'vi', { numeric: true }));
    return { groups, detectedMonHoc };
  }

  function analyzeDoiNhomTarget(doc, target) {
    const targetN = normNhom(target.nhom);
    let matchedRow = null;
    let activeBtn = null;
    let foundMonhoc = target.monhoc;
    let foundNhom = target.nhom;

    for (const node of doc.querySelectorAll('[onclick], [onchange], a[href*="doinhom"]')) {
      const m = getActionAttr(node).match(/doinhom\s*\(\s*(['"]?)([^,'"\)]+)\1\s*,\s*(['"]?)([^,'"\)]+)\3\s*\)/i);
      if (!m) continue;
      if (normNhom(m[4]) === targetN) {
        foundMonhoc = m[2].trim();
        foundNhom = m[4].trim();
        matchedRow = node.closest('tr');
        if (!isNodeDisabled(node)) activeBtn = node;
        break;
      }
    }

    if (!matchedRow) {
      for (const node of doc.querySelectorAll('[onclick], [onchange], a[href*="chonnhomxemtkb"]')) {
        const m = getActionAttr(node).match(/chonnhomxemtkb\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
        if (!m) continue;
        const parts = m[2].split('~^~');
        if (parts.length >= 3 && normNhom(parts[2]) === targetN) {
          matchedRow = node.closest('tr');
          break;
        }
      }
    }

    if (!matchedRow) {
      return { open: null, hasBtn: false, monhoc: foundMonhoc, nhom: foundNhom, reason: `Không tìm thấy dòng nhóm ${target.nhom}` };
    }

    const seat = analyzeSeatInRow(matchedRow);
    const hasBtn = Boolean(activeBtn);
    if (seat.open === true) {
      return { open: true, hasBtn, monhoc: foundMonhoc, nhom: foundNhom, reason: `${seat.reason}${hasBtn ? ' · Có nút đổi' : ' · Chưa hiện nút đổi'}` };
    }
    if (seat.open === false) {
      return { open: false, hasBtn, monhoc: foundMonhoc, nhom: foundNhom, reason: seat.reason };
    }
    if (target.fromTkb && hasBtn) {
      return { open: true, hasBtn, monhoc: foundMonhoc, nhom: foundNhom, reason: 'Nút doinhom vừa xuất hiện lại!' };
    }
    if (!hasBtn) {
      return { open: false, hasBtn, monhoc: foundMonhoc, nhom: foundNhom, reason: 'Chưa thấy nút doinhom khả dụng (và chưa rõ cột sĩ số)' };
    }
    return { open: null, hasBtn, monhoc: foundMonhoc, nhom: foundNhom, reason: 'Nút doinhom đang hiện sẵn nhưng không đọc được cột sĩ số' };
  }

  function parseDangKyGroups(html) {
    const doc = parseHtml(html);
    const found = new Map();
    doc.querySelectorAll('[onclick], [onchange], a[href*="chonnhommondangky"]').forEach((node) => {
      const m = getActionAttr(node).match(/chonnhommondangky\s*\(\s*(['"]?)([^'")]+)\1\s*\)/i);
      if (!m) return;
      const id = m[2].trim();
      if (found.has(id)) return;
      const tr = node.closest('tr');
      const info = tr ? cleanText(tr.textContent).slice(0, 140) : id;
      const tkbId = extractTkbIdFromRow(tr);
      const matchKey = suggestMatchKey(tr, id);
      found.set(id, { id, info, tkbId, matchKey });
    });
    return [...found.values()];
  }

  function renderCheckList(containerId, items, buildLabel, getKey) {
    const box = document.getElementById(containerId);
    if (!box) return;
    box.innerHTML = '';
    if (!items.length) {
      box.appendChild(el('div', {
        class: 'ht-empty',
        text: 'Chưa tách được nhóm tự động. Xem dòng [Debug], nhập thủ công hoặc bấm "Copy HTML mẫu".',
      }));
      return;
    }
    items.forEach((item, idx) => {
      const chk = el('input', { type: 'checkbox', value: getKey(item), 'data-idx': String(idx) });
      const labelEl = el('label', { class: 'ht-item-lbl' }, [chk, el('span', { text: buildLabel(item) })]);
      const rowChildren = [labelEl];
      if (item.tkbId) {
        rowChildren.push(el('button', {
          class: 'ht-btn-mini',
          text: 'TKB',
          title: 'Xem thời khóa biểu nhóm này',
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            viewGroupTkb(item.tkbId, buildLabel(item).slice(0, 60));
          },
        }));
      }
      box.appendChild(el('div', { class: 'ht-item' }, rowChildren));
    });
  }

  function renderDoiGroupList() {
    renderCheckList(
      'ht-doi-groups',
      state.doiGroups,
      (g) => `[Nhóm ${g.nhom}${g.fromTkb ? ' · Ẩn nút' : ''}] ${g.info}`,
      (g) => `${g.monhoc}||${g.nhom}`
    );
  }

  function badgeMeta(status) {
    if (status === 'done') return { cls: 'ht-badge-done', text: 'XONG' };
    if (status === 'active') return { cls: 'ht-badge-active', text: 'ĐANG SĂN' };
    if (status === 'skipped' || status === 'skip_th') return { cls: 'ht-badge-skip', text: 'BỎ QUA' };
    if (status === 'paused') return { cls: 'ht-badge-paused', text: 'TẠM DỪNG' };
    return { cls: 'ht-badge-pending', text: 'CHỜ' };
  }

  // --- Queue Rendering & Manipulation (DK moi) ---
  function renderDkQueue() {
    const box = document.getElementById('ht-dk-queue-list');
    const countEl = document.getElementById('ht-dk-queue-count');
    const doneN = state.dkQueue.filter((c) => c.status === 'done').length;
    if (countEl) countEl.textContent = `${doneN}/${state.dkQueue.length} xong`;
    if (!box) return;
    box.innerHTML = '';
    if (!state.dkQueue.length) {
      box.appendChild(el('div', {
        class: 'ht-empty',
        text: 'Chưa có học phần nào trong hàng đợi. Tải nhóm → tích chọn → bấm "+ Thêm vào hàng đợi ĐK".',
      }));
      return;
    }
    state.dkQueue.forEach((course, idx) => {
      const bm = badgeMeta(course.status);
      const pendingGroups = course.groups.filter((g) => g.status === 'pending').length;
      const head = el('div', { class: 'ht-q-head' }, [
        el('div', { class: 'ht-q-title-wrap' }, [
          el('span', { class: `ht-badge ${bm.cls}`, text: bm.text }),
          el('span', { class: 'ht-q-title', text: `${idx + 1}. ${course.name}` }),
        ]),
        el('div', { class: 'ht-q-actions' }, [
          el('button', {
            class: 'ht-btn-tiny',
            text: '↑',
            title: 'Ưu tiên cao hơn',
            disabled: idx === 0 || state.running,
            onclick: () => {
              const tmp = state.dkQueue[idx - 1];
              state.dkQueue[idx - 1] = state.dkQueue[idx];
              state.dkQueue[idx] = tmp;
              saveState(); renderDkQueue();
            },
          }),
          el('button', {
            class: 'ht-btn-tiny',
            text: '↓',
            title: 'Hạ ưu tiên',
            disabled: idx === state.dkQueue.length - 1 || state.running,
            onclick: () => {
              const tmp = state.dkQueue[idx + 1];
              state.dkQueue[idx + 1] = state.dkQueue[idx];
              state.dkQueue[idx] = tmp;
              saveState(); renderDkQueue();
            },
          }),
          el('button', {
            class: 'ht-btn-tiny',
            text: '↻',
            title: 'Đặt lại môn này về CHỜ',
            disabled: state.running,
            onclick: () => {
              course.status = 'pending';
              course.note = '';
              course.cursor = 0;
              course.groups.forEach((g) => { g.status = 'pending'; g.note = ''; });
              saveState(); renderDkQueue();
            },
          }),
          el('button', {
            class: 'ht-btn-tiny ht-btn-tiny-del',
            text: '×',
            title: 'Xóa môn khỏi hàng đợi',
            disabled: state.running,
            onclick: () => {
              state.dkQueue.splice(idx, 1);
              saveState(); renderDkQueue();
            },
          }),
        ]),
      ]);

      const groupTags = course.groups.map((g, gIdx) => {
        const gStyle = g.status === 'done'
          ? 'color:#4ade80'
          : (g.status === 'skip_th' || g.status === 'skipped' ? 'color:#64748b;text-decoration:line-through' : 'color:#cbd5e1');
        return el('div', { class: 'ht-q-sub', style: gStyle }, [
          el('span', { text: `• ${g.info.slice(0, 72)}${g.status === 'skip_th' ? ' [Có TH riêng]' : ''}` }),
          !state.running
            ? el('button', {
                class: 'ht-btn-tiny ht-btn-tiny-del',
                text: '×',
                title: 'Bỏ nhóm này',
                onclick: () => {
                  course.groups.splice(gIdx, 1);
                  if (!course.groups.length) state.dkQueue.splice(idx, 1);
                  saveState(); renderDkQueue();
                },
              })
            : null,
        ]);
      });

      const metaLine = el('div', {
        class: 'ht-q-meta',
        text: `${course.code || 'Thủ công'} · ${pendingGroups}/${course.groups.length} nhóm đang chờ${course.note ? ' · ' + course.note : ''}`,
      });

      box.appendChild(el('div', { class: 'ht-q-card' }, [head, metaLine, ...groupTags]));
    });
  }

  function addSelectedToDkQueue(silentIfEmpty = false) {
    const chks = [...document.querySelectorAll('#ht-dk-groups input[type="checkbox"]:checked')];
    const fromChecks = chks.map((c) => state.dkGroups[Number(c.getAttribute('data-idx'))]).filter(Boolean);
    const manualRaw = (document.getElementById('ht-dk-manual').value || '').trim();
    const manualLines = manualRaw
      ? manualRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((id) => ({ id, info: `ID: ${id.slice(0, 40)}`, tkbId: '' }))
      : [];

    const selected = [...fromChecks, ...manualLines];
    if (!selected.length) {
      if (!silentIfEmpty) logMsg('Hãy tích chọn ít nhất 1 nhóm hoặc dán ID nhóm thủ công trước khi thêm.', 'warn');
      return false;
    }

    const meta = state.dkCurrentMeta || {};
    const typedCode = cleanText(document.getElementById('ht-dk-code').value);
    const code = fromChecks.length ? (meta.code || typedCode || 'HP') : (typedCode || 'Thủ công');
    const param = fromChecks.length ? (meta.param || resolveParamFromCode(typedCode)) : resolveParamFromCode(typedCode);
    const name = fromChecks.length ? (meta.name || code) : (typedCode ? `${typedCode} (Thủ công)` : 'Nhóm thủ công');

    // Tim mon da co trong hang doi de gop nhom trung
    const matchKey = param || code;
    let existing = state.dkQueue.find((c) => (param && c.param === param) || (!param && c.code === matchKey));
    let added = 0;

    if (existing) {
      const idSet = new Set(existing.groups.map((g) => g.id));
      selected.forEach((g) => {
        if (!idSet.has(g.id)) {
          existing.groups.push({ id: g.id, info: g.info, tkbId: g.tkbId || '', status: 'pending', note: '' });
          idSet.add(g.id);
          added++;
        }
      });
      if (added > 0 && existing.status === 'skipped') existing.status = 'pending';
      logMsg(`Đã gộp thêm ${added} nhóm mới vào "${existing.name}" (bỏ qua nhóm trùng).`, added ? 'ok' : 'warn');
    } else {
      const uniq = [];
      const idSet = new Set();
      selected.forEach((g) => {
        if (!idSet.has(g.id)) {
          uniq.push({ id: g.id, info: g.info, tkbId: g.tkbId || '', status: 'pending', note: '' });
          idSet.add(g.id);
          added++;
        }
      });
      state.dkQueue.push({
        uid: uid('dk'),
        code,
        param: param || '',
        name,
        groups: uniq,
        cursor: 0,
        status: 'pending',
        note: '',
      });
      logMsg(`Đã thêm "${name}" (${added} nhóm) vào hàng đợi ĐK.`, 'ok');
    }

    chks.forEach((c) => { c.checked = false; });
    if (manualLines.length) document.getElementById('ht-dk-manual').value = '';
    saveState();
    renderDkQueue();
    return added > 0;
  }

  // --- Queue Rendering & Manipulation (Doi nhom) ---
  function renderDoiQueue() {
    const box = document.getElementById('ht-doi-queue-list');
    const countEl = document.getElementById('ht-doi-queue-count');
    const doneN = state.doiQueue.filter((c) => c.status === 'done').length;
    if (countEl) countEl.textContent = `${doneN}/${state.doiQueue.length} xong`;
    if (!box) return;
    box.innerHTML = '';
    if (!state.doiQueue.length) {
      box.appendChild(el('div', {
        class: 'ht-empty',
        text: 'Chưa có môn nào trong hàng đợi Đổi nhóm. Tải nhóm → tích chọn → bấm "+ Thêm vào hàng đợi Đổi".',
      }));
      return;
    }
    state.doiQueue.forEach((item, idx) => {
      const bm = badgeMeta(item.status);
      const pendingGroups = item.groups.filter((g) => g.status === 'pending').length;
      const head = el('div', { class: 'ht-q-head' }, [
        el('div', { class: 'ht-q-title-wrap' }, [
          el('span', { class: `ht-badge ${bm.cls}`, text: bm.text }),
          el('span', { class: 'ht-q-title', text: `${idx + 1}. ${item.subjectName}` }),
        ]),
        el('div', { class: 'ht-q-actions' }, [
          el('button', {
            class: 'ht-btn-tiny',
            text: '↻',
            title: 'Đặt lại về CHỜ',
            disabled: state.running,
            onclick: () => {
              item.status = 'pending';
              item.note = '';
              item.cursor = 0;
              item.groups.forEach((g) => { g.status = 'pending'; g.note = ''; });
              saveState(); renderDoiQueue();
            },
          }),
          el('button', {
            class: 'ht-btn-tiny ht-btn-tiny-del',
            text: '×',
            title: 'Xóa môn khỏi hàng đợi',
            disabled: state.running,
            onclick: () => {
              state.doiQueue.splice(idx, 1);
              saveState(); renderDoiQueue();
            },
          }),
        ]),
      ]);
      const groupTags = item.groups.map((g, gIdx) => {
        const gStyle = g.status === 'done'
          ? 'color:#4ade80'
          : (g.status === 'skip_th' || g.status === 'skipped' ? 'color:#64748b;text-decoration:line-through' : 'color:#cbd5e1');
        return el('div', { class: 'ht-q-sub', style: gStyle }, [
          el('span', { text: `• Nhóm ${g.nhom}${g.fromTkb ? ' [Ẩn nút]' : ''}${g.status === 'skip_th' ? ' [Có TH riêng]' : ''}` }),
          !state.running
            ? el('button', {
                class: 'ht-btn-tiny ht-btn-tiny-del',
                text: '×',
                title: 'Bỏ nhóm này',
                onclick: () => {
                  item.groups.splice(gIdx, 1);
                  if (!item.groups.length) state.doiQueue.splice(idx, 1);
                  saveState(); renderDoiQueue();
                },
              })
            : null,
        ]);
      });
      const metaLine = el('div', {
        class: 'ht-q-meta',
        text: `${pendingGroups}/${item.groups.length} nhóm đang chờ${item.note ? ' · ' + item.note : ''}`,
      });
      box.appendChild(el('div', { class: 'ht-q-card' }, [head, metaLine, ...groupTags]));
    });
  }

  function addSelectedToDoiQueue(silentIfEmpty = false) {
    const chks = [...document.querySelectorAll('#ht-doi-groups input[type="checkbox"]:checked')];
    const selected = chks.map((c) => state.doiGroups[Number(c.getAttribute('data-idx'))]).filter(Boolean);
    if (!selected.length) {
      if (!silentIfEmpty) logMsg('Hãy tích chọn ít nhất 1 nhóm đổi trước khi thêm vào hàng đợi.', 'warn');
      return false;
    }

    const sel = document.getElementById('ht-doi-subject');
    const subjectId = (sel && sel.value) || selected[0].monhoc;
    const subjectOpt = sel && sel.selectedOptions && sel.selectedOptions[0];
    const subjectName = (subjectOpt && subjectOpt.value ? subjectOpt.textContent : `ID môn ${selected[0].monhoc}`);

    let existing = state.doiQueue.find((d) => d.subjectId === subjectId);
    let added = 0;
    if (existing) {
      const kSet = new Set(existing.groups.map((g) => `${g.monhoc}||${normNhom(g.nhom)}`));
      selected.forEach((g) => {
        const k = `${g.monhoc}||${normNhom(g.nhom)}`;
        if (!kSet.has(k)) {
          existing.groups.push({ monhoc: g.monhoc, nhom: g.nhom, info: g.info, tkbId: g.tkbId || '', fromTkb: Boolean(g.fromTkb), status: 'pending', note: '' });
          kSet.add(k);
          added++;
        }
      });
      if (added > 0 && existing.status === 'skipped') existing.status = 'pending';
      logMsg(`Đã gộp thêm ${added} nhóm vào "${existing.subjectName}".`, added ? 'ok' : 'warn');
    } else {
      const uniq = [];
      const kSet = new Set();
      selected.forEach((g) => {
        const k = `${g.monhoc}||${normNhom(g.nhom)}`;
        if (!kSet.has(k)) {
          uniq.push({ monhoc: g.monhoc, nhom: g.nhom, info: g.info, tkbId: g.tkbId || '', fromTkb: Boolean(g.fromTkb), status: 'pending', note: '' });
          kSet.add(k);
          added++;
        }
      });
      state.doiQueue.push({
        uid: uid('doi'),
        subjectId,
        subjectName,
        groups: uniq,
        cursor: 0,
        status: 'pending',
        note: '',
      });
      logMsg(`Đã thêm "${subjectName}" (${added} nhóm) vào hàng đợi Đổi nhóm.`, 'ok');
    }

    chks.forEach((c) => { c.checked = false; });
    saveState();
    renderDoiQueue();
    return added > 0;
  }

  function addManualDoiGroup() {
    const monhoc = cleanText(document.getElementById('ht-doi-manual-mh').value);
    const nhom = cleanText(document.getElementById('ht-doi-manual-nhom').value);
    if (!monhoc || !nhom) {
      logMsg('Hãy nhập đủ cả ID môn (idmh) và số nhóm (vd: 03).', 'warn');
      return;
    }
    const key = `${monhoc}||${nhom}`;
    let existing = state.doiGroups.find((g) => `${g.monhoc}||${g.nhom}` === key);
    if (!existing) {
      existing = { monhoc, nhom, info: `Nhóm thủ công (idmh=${monhoc})`, tkbId: '', fromTkb: true };
      state.doiGroups.push(existing);
      renderDoiGroupList();
    }
    const chk = [...document.querySelectorAll('#ht-doi-groups input[type="checkbox"]')].find((c) => c.value === key);
    if (chk) chk.checked = true;
    logMsg(`Đã thêm và tích sẵn Nhóm ${nhom}.`, 'ok');
  }

  // --- Swap Target Analysis ---
  function findTargetRowInDoc(doc, target) {
    if (target.id) {
      const nodes = [...doc.querySelectorAll('[onclick], [onchange], a[href*="chonnhommondangky"], input')];
      for (const n of nodes) {
        const act = getActionAttr(n);
        if (act.includes(target.id) || (n.value && n.value.trim() === target.id)) {
          const row = n.closest('tr');
          if (row) return { row, trigger: n, matchedBy: 'id' };
        }
      }
    }
    if (target.matchKey) {
      const keyLower = target.matchKey.toLowerCase();
      for (const tr of doc.querySelectorAll('tr')) {
        if (tr.querySelector('tr')) continue;
        const txt = cleanText(tr.textContent).toLowerCase();
        if (txt && txt.includes(keyLower)) {
          const trigger = tr.querySelector('[onclick*="chonnhommondangky"], a[href*="chonnhommondangky"], input[type="radio"], input[type="checkbox"], button, input[type="button"]');
          return { row: tr, trigger, matchedBy: 'từ khóa' };
        }
      }
    }
    return null;
  }

  function parseFullKeywordMatcher(raw) {
    const s = cleanText(raw);
    if (!s) return null;
    try {
      return new RegExp(s, 'i');
    } catch (_) {
      const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(escaped, 'i');
    }
  }

  function analyzeSwapTarget(doc, target, mode, customFullRaw) {
    const found = findTargetRowInDoc(doc, target);
    if (!found) {
      return {
        open: null,
        rowText: '',
        reason: mode === 'btn_appear'
          ? 'Không tìm thấy dòng nhóm mục tiêu trong HTML trả về'
          : 'Không thấy dòng khớp ID / từ khóa nhận diện',
      };
    }

    const { row, trigger, matchedBy } = found;
    const rowText = cleanText(row.textContent);
    const customRe = parseFullKeywordMatcher(customFullRaw);
    if (customRe && customRe.test(rowText)) {
      return { open: false, rowText, reason: `Khớp từ khóa ĐẦY "${customFullRaw}" (${matchedBy})` };
    }

    const triggerDisabled = isNodeDisabled(trigger);
    if (mode === 'btn_appear') {
      const hasActiveAction = Boolean(trigger && /chonnhommondangky/i.test(getActionAttr(trigger)) && !triggerDisabled);
      return {
        open: hasActiveAction,
        rowText,
        reason: hasActiveAction
          ? `Có nút/lệnh chonnhommondangky hoạt động (${matchedBy})`
          : `Chưa thấy nút chọn nhóm khả dụng (${matchedBy})`,
      };
    }

    const seat = analyzeSeatInRow(row);
    if (seat.open !== null) {
      return { open: seat.open, rowText, reason: seat.reason };
    }
    if (triggerDisabled) {
      return { open: false, rowText, reason: 'Nút chọn nhóm đang bị khóa (disabled)' };
    }
    return { open: null, rowText, reason: `${seat.reason} (thử "Nút xuất hiện" hoặc "Copy HTML mẫu")` };
  }

  function updateSwapPreview(text, level = 'info') {
    const box = document.getElementById('ht-swap-preview');
    if (!box) return;
    const colors = { info: '#cbd5e1', ok: '#4ade80', warn: '#fbbf24', err: '#f87171' };
    box.style.color = colors[level] || colors.info;
    box.textContent = maskSensitive(text);
  }

  function syncSwapRiskUI() {
    const actionEl = document.getElementById('ht-swap-action');
    const wrap = document.getElementById('ht-swap-risk-wrap');
    if (wrap && actionEl) {
      wrap.style.display = actionEl.value === 'auto' ? 'flex' : 'none';
    }
  }

  // --- Prompt Boxes (Confirm / Pause / Rollback) ---
  function waitForSwapConfirm(summaryText) {
    return new Promise((resolve) => {
      const box = document.getElementById('ht-swap-confirm-box');
      const txt = document.getElementById('ht-swap-confirm-text');
      if (txt) txt.textContent = summaryText;
      if (box) box.style.display = 'block';
      state.swapDecisionResolver = (choice) => {
        state.swapDecisionResolver = null;
        if (box) box.style.display = 'none';
        resolve(choice);
      };
    });
  }

  function waitForDoiDecision(summaryText) {
    return new Promise((resolve) => {
      const box = document.getElementById('ht-doi-action-box');
      const txt = document.getElementById('ht-doi-action-text');
      if (txt) txt.textContent = summaryText;
      if (box) box.style.display = 'block';
      state.doiDecisionResolver = (choice) => {
        state.doiDecisionResolver = null;
        if (box) box.style.display = 'none';
        resolve(choice);
      };
    });
  }

  function waitForDkPause(summaryText) {
    return new Promise((resolve) => {
      const box = document.getElementById('ht-dk-pause-box');
      const txt = document.getElementById('ht-dk-pause-text');
      if (txt) txt.textContent = summaryText;
      if (box) box.style.display = 'block';
      setStatus('Tạm dừng — chờ xác nhận');
      state.dkPauseResolver = (choice) => {
        state.dkPauseResolver = null;
        if (box) box.style.display = 'none';
        resolve(choice);
      };
    });
  }

  function hideAllDecisionBoxes() {
    const map = [
      ['ht-swap-confirm-box', 'swapDecisionResolver'],
      ['ht-doi-action-box', 'doiDecisionResolver'],
      ['ht-dk-pause-box', 'dkPauseResolver'],
    ];
    map.forEach(([boxId, resKey]) => {
      const box = document.getElementById(boxId);
      if (box) box.style.display = 'none';
      if (state[resKey]) {
        const fn = state[resKey];
        state[resKey] = null;
        fn('stop');
      }
    });
  }

  function showRollbackBox(rollbackId, oldLabel) {
    const box = document.getElementById('ht-swap-rollback-box');
    const btn = document.getElementById('ht-swap-rollback-btn');
    const txt = document.getElementById('ht-swap-rollback-text');
    if (!box || !btn) return;
    if (txt) txt.textContent = `Đã xóa "${oldLabel}" nhưng hụt lớp mới. Bấm để thử ĐK lại lớp cũ.`;
    btn.onclick = async () => {
      btn.disabled = true;
      logMsg('Đang thử đăng ký lại lớp cũ...', 'warn');
      try {
        const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(rollbackId), BASE_TIMEOUT_MS);
        const msg = $(xml).find('Result').find('msg').text();
        if (msg === 'OK') {
          logMsg('ĐÃ ĐĂNG KÝ LẠI LỚP CŨ THÀNH CÔNG! Hãy mở tab mới kiểm tra.', 'ok');
          beepSuccess();
          box.style.display = 'none';
        } else {
          logMsg(`Đăng ký lại thất bại: ${safeDecode(msg) || msg}`, 'err');
          beepAlarm();
        }
      } catch (e) {
        logMsg(`Lỗi mạng khi ĐK lại lớp cũ: ${e.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    };
    box.style.display = 'block';
  }

  // --- Timetable (TKB) ---
  function setTkbView(view) {
    state.tkbView = view;
    const pCard = document.getElementById('ht-tkb-personal-card');
    const gCard = document.getElementById('ht-tkb-group-card');
    const bP = document.getElementById('ht-tkb-mode-personal');
    const bG = document.getElementById('ht-tkb-mode-group');
    const bB = document.getElementById('ht-tkb-mode-both');
    if (bP) bP.classList.toggle('active', view === 'personal');
    if (bG) bG.classList.toggle('active', view === 'group');
    if (bB) bB.classList.toggle('active', view === 'both');
    if (pCard) pCard.style.display = view === 'personal' || view === 'both' ? 'block' : 'none';
    if (gCard) gCard.style.display = view === 'group' || view === 'both' ? 'block' : 'none';
    panel.classList.toggle('ht-tkb-split', view === 'both');
  }

  function findPersonalTkbElement() {
    const candidates = ['#tkb', '#thoikhoabieu', '#thoi_khoa_bieu', '#div_tkb', '#tb_tkb', '#tkbsinhvien', '#tab_tkb'];
    for (const sel of candidates) {
      const node = document.querySelector(sel);
      if (node && !node.closest('#hpu2-tool') && node.querySelector('table')) return node;
    }

    let bestNode = null;
    let bestScore = 0;
    document.querySelectorAll('table').forEach((tbl) => {
      if (tbl.closest('#hpu2-tool') || tbl.closest('[id^="dlg_"]')) return;
      if (tbl.querySelectorAll('tr').length < 2) return;
      const text = cleanText(tbl.textContent);
      if (text.length < 20) return;

      let score = 0;
      if (/Xóa đăng ký|Xác nhận đăng ký|Đổi nhóm/i.test(text)) score -= 50;
      if (tbl.querySelector('table')) score -= 12;
      [
        /Thứ\s*2|Thứ\s*hai|\bT2\b/i,
        /Thứ\s*3|Thứ\s*ba|\bT3\b/i,
        /Thứ\s*4|Thứ\s*tư|\bT4\b/i,
        /Thứ\s*5|Thứ\s*năm|\bT5\b/i,
        /Thứ\s*6|Thứ\s*sáu|\bT6\b/i,
        /Thứ\s*7|Thứ\s*bảy|\bT7\b/i,
        /Chủ\s*nhật|\bCN\b/i,
      ].forEach((re) => { if (re.test(text)) score += 5; });
      if (/\bTiết\b|\bBuổi\b/i.test(text)) score += 6;
      if (/\bSáng\b/i.test(text) && /\bChiều\b/i.test(text)) score += 5;
      if (/tkb|thoikhoabieu|thoi_khoa_bieu/i.test(`${tbl.id} ${tbl.className}`)) score += 8;

      const prevText = tbl.previousElementSibling ? cleanText(tbl.previousElementSibling.textContent) : '';
      const parentId = tbl.parentElement ? `${tbl.parentElement.id} ${tbl.parentElement.className}` : '';
      if (/thời\s*khóa\s*biểu|tkb/i.test(`${prevText} ${parentId}`)) score += 6;

      if (score > bestScore) { bestScore = score; bestNode = tbl; }
    });
    return bestScore >= 10 ? bestNode : null;
  }

  function scanPageTkb(silent = false) {
    const box = document.getElementById('ht-tkb-personal-body');
    const title = document.getElementById('ht-tkb-personal-title');
    if (!box) return false;
    const node = findPersonalTkbElement();
    box.innerHTML = '';
    if (!node) {
      state.hasPersonalTkb = false;
      if (title) title.textContent = 'TKB của tôi (chưa tìm thấy bảng trên trang)';
      box.appendChild(el('div', {
        class: 'ht-empty ht-empty-light',
        text: 'Chưa thấy bảng Thời khóa biểu sinh viên trong trang. Hãy mở mục "Thời khóa biểu sinh viên" rồi bấm "Quét TKB trang", hoặc bấm "Mở TKB trường".',
      }));
      if (!silent) logMsg('Không tìm thấy bảng Thời khóa biểu trên trang hiện tại.', 'warn');
      return false;
    }

    const html = node.tagName === 'TABLE' ? node.outerHTML : node.innerHTML;
    box.appendChild(sanitizeToFragment(html));
    state.hasPersonalTkb = true;
    if (title) title.textContent = `TKB của tôi (quét lúc ${new Date().toTimeString().slice(0, 8)})`;
    if (!silent) logMsg('Đã tải Thời khóa biểu sinh viên từ trang.', 'ok');
    return true;
  }

  async function viewGroupTkb(tkbId, fallbackLabel = '') {
    const id = cleanText(tkbId);
    if (!id) {
      logMsg('Hãy nhập ID nhóm để xem get_tkb.', 'warn');
      return;
    }
    const idInput = document.getElementById('ht-tkb-group-id');
    if (idInput) idInput.value = id;

    logMsg('Đang tải TKB nhóm...');
    try {
      const { xml, jqXHR } = await retryReadAjax((t) => ajaxPost('get_tkb', 'id=' + enc(id), t), 'get_tkb', 2);
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'get_tkb');
        logMsg('Phản hồi get_tkb không có thẻ <Result>.', 'err');
        return;
      }
      const msg = $r.find('msg').text();
      if (msg !== 'OK') {
        logMsg(`Không lấy được TKB nhóm (msg="${msg}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      const nhom = cleanText($r.find('nhom').text()) || fallbackLabel || 'Nhóm';
      setLastHtml(html, 'get_tkb');

      const box = document.getElementById('ht-tkb-group-body');
      const title = document.getElementById('ht-tkb-group-title');
      if (title) title.textContent = `TKB nhóm: ${nhom}`;
      if (box) { box.innerHTML = ''; box.appendChild(sanitizeToFragment(html)); }
      state.hasGroupTkb = true;
      switchTab('tkb');
      setTkbView(state.hasPersonalTkb ? 'both' : 'group');
      logMsg(`Đã tải TKB nhóm "${nhom}".`, 'ok');
    } catch (e) {
      logMsg(`Lỗi tải TKB nhóm: ${e.message}`, 'err');
    }
  }

  function openOfficialTkb(type) {
    if (type === 'new' && typeof window.thucHienInTkb_new === 'function') {
      window.thucHienInTkb_new();
      logMsg('Đã mở trang TKB trường (public_tkb) ở tab mới.', 'ok');
      return;
    }
    if (type === 'in' && typeof window.thucHienInTkb === 'function') {
      window.thucHienInTkb();
      logMsg('Đã mở trang in TKB (public_in) ở tab mới.', 'ok');
      return;
    }
    const target = type === 'in' ? 'public_in' : 'public_tkb';
    const form = document.getElementById('frm_InTkb');
    if (form) {
      const oldAction = form.getAttribute('action');
      const oldTarget = form.getAttribute('target');
      form.setAttribute('action', BASE + target);
      form.setAttribute('target', '_blank');
      form.submit();
      if (oldAction !== null) form.setAttribute('action', oldAction);
      else form.removeAttribute('action');
      if (oldTarget !== null) form.setAttribute('target', oldTarget);
      else form.removeAttribute('target');
      logMsg(`Đã mở ${target} từ form #frm_InTkb ở tab mới.`, 'ok');
    } else {
      logMsg('Không tìm thấy hàm in TKB hoặc form #frm_InTkb trên trang.', 'warn');
    }
  }

  // --- API Loaders (co retry nhe) ---
  async function loadDoiNhomGroups() {
    const sel = document.getElementById('ht-doi-subject');
    const id = (sel && sel.value) || '';
    if (!id) {
      logMsg('Chưa chọn môn để tải danh sách nhóm (hoặc chưa quét thấy nút Đổi nhóm).', 'warn');
      return;
    }
    logMsg('Đang tải danh sách nhóm đổi...');
    try {
      const { xml, jqXHR } = await retryReadAjax((t) => ajaxPost('public_get_info_doinhom', 'id=' + enc(id), t), 'Tải nhóm đổi', 3);
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'public_get_info_doinhom');
        logMsg('Phản hồi đổi nhóm không có thẻ <Result>. Bấm "Copy HTML mẫu" để kiểm tra.', 'err');
        return;
      }
      const msg = $r.find('msg').text();
      if (msg !== 'OK') {
        setLastHtml(jqXHR && jqXHR.responseText, 'public_get_info_doinhom');
        logMsg(`Không lấy được danh sách nhóm (msg="${msg}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      setLastHtml(html, 'public_get_info_doinhom');

      const { groups, detectedMonHoc } = parseDoiNhomGroups(html, id);
      state.doiGroups = groups;
      renderDoiGroupList();

      const mhInput = document.getElementById('ht-doi-manual-mh');
      if (mhInput && groups.length) mhInput.value = groups[0].monhoc;

      const fromTkbCount = groups.filter((g) => g.fromTkb).length;
      const monName = cleanText($r.find('monhoc').text());
      logMsg(`Đã tải ${groups.length} nhóm${monName ? ' cho ' + monName : ''}${fromTkbCount ? ` (${fromTkbCount} nhóm lấy dự phòng từ TKB)` : ''}.`, groups.length ? 'ok' : 'warn');
      if (!detectedMonHoc) logHtmlDebug('doinhom', html);
    } catch (e) {
      logMsg(`Lỗi tải nhóm đổi: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  async function loadCtdtList() {
    logMsg('Đang tải danh sách học phần CTĐT...');
    try {
      const { xml, jqXHR } = await retryReadAjax((t) => ajaxPost('public_get_info_hoc_phan_ctdt', '', t), 'Tải CTĐT', 3);
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'ctdt');
        logMsg('Phản hồi CTĐT không có thẻ <Result>.', 'err');
        return;
      }
      if ($r.find('msg').text() !== 'OK') {
        setLastHtml(jqXHR && jqXHR.responseText, 'ctdt');
        logMsg(`Không lấy được danh sách CTĐT (msg="${$r.find('msg').text()}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      setLastHtml(html, 'ctdt');
      const doc = parseHtml(html);
      const items = [];
      doc.querySelectorAll('tr').forEach((tr) => {
        const tds = tr.querySelectorAll('td');
        if (tds.length < 3) return;
        const ma = cleanText(tds[1].textContent);
        const ten = cleanText(tds[2].textContent);
        if (!ma || /^mã/i.test(ma)) return;
        let idParam = '';
        const trigger = tr.querySelector('[onclick], [onchange], a[href*="chondangkymonhoc"], input');
        if (trigger) {
          const m = getActionAttr(trigger).match(/chondangkymonhoc\s*\(\s*([^)]*)\)/i);
          if (m) {
            const parts = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, ''));
            if (parts[1] === '1') {
              const hidden = doc.getElementById('h_chonhp_' + parts[0]) || document.getElementById('h_chonhp_' + parts[0]);
              if (hidden && hidden.value) idParam = hidden.value;
            } else if (parts[0] && parts[0] !== 'undefined') {
              idParam = parts[0];
            }
          } else if (trigger.tagName === 'INPUT' && trigger.value && trigger.value !== 'on') {
            idParam = trigger.value.trim();
          }
        }
        items.push({ ma, ten, idParam });
      });
      state.dkCtdt = items;
      const sel = document.getElementById('ht-dk-ctdt');
      if (sel) {
        sel.innerHTML = '';
        sel.appendChild(el('option', { value: '', text: `-- Chọn từ ${items.length} học phần CTĐT --` }));
        items.forEach((it, i) => sel.appendChild(el('option', { value: String(i), text: `${it.ma} - ${it.ten}` })));
      }
      logMsg(`Đã tải ${items.length} học phần CTĐT.`, items.length ? 'ok' : 'warn');
      if (!items.length) logHtmlDebug('ctdt', html);
    } catch (e) {
      logMsg(`Lỗi tải CTĐT: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  function resolveDkInput() {
    const manualCode = cleanText(document.getElementById('ht-dk-code').value);
    if (manualCode) {
      const code = manualCode.includes('~^~') ? manualCode.split('~^~').pop() : manualCode;
      return { code, param: resolveParamFromCode(manualCode), name: code };
    }
    const selVal = document.getElementById('ht-dk-ctdt').value;
    if (selVal !== '') {
      const it = state.dkCtdt[Number(selVal)];
      if (it) {
        return {
          code: it.ma,
          param: it.idParam || resolveParamFromCode(it.ma),
          name: `${it.ma} - ${it.ten}`,
        };
      }
    }
    return { code: '', param: '', name: '' };
  }

  async function loadDangKyGroups() {
    const inp = resolveDkInput();
    if (!inp.param) {
      logMsg('Chưa có mã HP hoặc không tìm thấy id_sv. Hãy nhập dạng id_sv~^~MA_HP.', 'warn');
      return;
    }
    logMsg(`Đang kiểm tra trạng thái xác nhận (${inp.code})...`);
    try {
      const checkRes = await retryReadAjax((t) => ajaxPost('public_check_xacnhan', 'id=' + enc(inp.param), t), 'Kiểm tra XN', 3);
      const $cr = $(checkRes.xml).find('Result');
      if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
        logMsg('Lưu ý: Còn học phần chưa xác nhận — bạn vẫn thêm được vào hàng đợi nhưng cần xác nhận hết trước khi bấm ĐK.', 'warn');
      }

      logMsg(`Đang tải danh sách nhóm ${inp.code}...`);
      const { xml, jqXHR } = await retryReadAjax((t) => ajaxPost('public_get_info', 'id=' + enc(inp.param), t), 'Tải nhóm ĐK', 3);
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'public_get_info');
        logMsg('Phản hồi public_get_info không có thẻ <Result>.', 'err');
        return;
      }
      const msg = $r.find('msg').text();
      if (msg === 'Exist') {
        logMsg(`Mã học phần "${inp.code}" không tồn tại.`, 'err');
        return;
      }
      if (msg !== 'OK') {
        setLastHtml(jqXHR && jqXHR.responseText, 'public_get_info');
        logMsg(`Không lấy được danh sách nhóm (msg="${msg}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      setLastHtml(html, 'public_get_info');
      state.dkGroups = parseDangKyGroups(html);
      const monName = cleanText($r.find('monhoc').text());
      state.dkCurrentMeta = {
        code: inp.code,
        param: inp.param,
        name: monName ? `${inp.code} - ${monName}` : inp.name,
      };
      renderCheckList('ht-dk-groups', state.dkGroups, (g) => g.info, (g) => g.id);
      logMsg(`Đã tải ${state.dkGroups.length} nhóm${monName ? ' cho ' + monName : ''}. Tích chọn rồi bấm "+ Thêm vào hàng đợi ĐK".`, state.dkGroups.length ? 'ok' : 'warn');
      if (!state.dkGroups.length) logHtmlDebug('dangky', html);
    } catch (e) {
      logMsg(`Lỗi tải nhóm đăng ký: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  async function loadSwapTargetGroups() {
    const raw = cleanText(document.getElementById('ht-swap-param').value);
    if (!raw) {
      logMsg('Hãy nhập mã HP lớp mong muốn (vd: INF208 hoặc id_sv~^~INF208).', 'warn');
      return;
    }
    const param = resolveParamFromCode(raw);
    if (!param) {
      logMsg('Không tự tìm thấy id_sv trên trang — hãy nhập dạng đầy đủ id_sv~^~MA_HP.', 'warn');
      return;
    }
    logMsg('Đang tải danh sách nhóm lớp mong muốn...');
    try {
      const checkRes = await retryReadAjax((t) => ajaxPost('public_check_xacnhan', 'id=' + enc(param), t), 'Kiểm tra XN', 2);
      const $cr = $(checkRes.xml).find('Result');
      if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
        logMsg('Lưu ý: Còn học phần chưa xác nhận trên tài khoản — HPU2 có thể chặn đăng ký mới!', 'warn');
      }

      const { xml, jqXHR } = await retryReadAjax((t) => ajaxPost('public_get_info', 'id=' + enc(param), t), 'Tải nhóm Swap', 3);
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'swap_get_info');
        logMsg('Phản hồi public_get_info không có thẻ <Result>.', 'err');
        return;
      }
      const msg = $r.find('msg').text();
      if (msg === 'Exist') {
        logMsg('Mã học phần không tồn tại.', 'err');
        return;
      }
      if (msg !== 'OK') {
        setLastHtml(jqXHR && jqXHR.responseText, 'swap_get_info');
        logMsg(`Không lấy được danh sách nhóm (msg="${msg}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      setLastHtml(html, 'swap_get_info');
      state.swapGroups = parseDangKyGroups(html);
      const sel = document.getElementById('ht-swap-target');
      if (sel) {
        sel.innerHTML = '';
        if (!state.swapGroups.length) {
          sel.appendChild(el('option', { value: '', text: '-- Chưa tách được nhóm (có thể dán ID bên dưới) --' }));
          logHtmlDebug('swap_get_info', html);
        } else {
          state.swapGroups.forEach((g, idx) => sel.appendChild(el('option', { value: String(idx), text: g.info })));
          const keyInput = document.getElementById('ht-swap-target-key');
          if (keyInput && state.swapGroups[0].matchKey) keyInput.value = state.swapGroups[0].matchKey;
        }
      }
      const monName = cleanText($r.find('monhoc').text());
      logMsg(`Đã tải ${state.swapGroups.length} nhóm mục tiêu${monName ? ' (' + monName + ')' : ''}.`, state.swapGroups.length ? 'ok' : 'warn');
    } catch (e) {
      logMsg(`Lỗi tải nhóm mục tiêu: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  function getSelectedSwapTarget() {
    const manualId = cleanText(document.getElementById('ht-swap-target-manual').value);
    const matchKey = cleanText(document.getElementById('ht-swap-target-key').value);
    if (manualId) return { id: manualId, info: `ID: ${manualId.slice(0, 40)}`, matchKey };
    const selVal = document.getElementById('ht-swap-target').value;
    if (selVal !== '') {
      const g = state.swapGroups[Number(selVal)];
      if (g) return { id: g.id, info: g.info, matchKey: matchKey || g.matchKey || '' };
    }
    return null;
  }

  async function testSwapCheckOnce() {
    const raw = cleanText(document.getElementById('ht-swap-param').value);
    if (!raw) {
      logMsg('Hãy nhập mã HP ở ô "Mã HP lớp mong muốn" trước khi kiểm tra thử.', 'warn');
      return;
    }
    const param = resolveParamFromCode(raw);
    if (!param) {
      logMsg('Không tự tìm thấy id_sv trên trang — hãy nhập dạng đầy đủ id_sv~^~MA_HP.', 'warn');
      return;
    }
    const target = getSelectedSwapTarget();
    const mode = document.getElementById('ht-swap-detect').value;
    const customFull = document.getElementById('ht-swap-custom-full').value;
    if (!target) {
      logMsg('Hãy chọn 1 nhóm mục tiêu hoặc nhập ID/từ khóa nhận diện dòng.', 'warn');
      return;
    }
    const checkMode = mode === 'probe_dk' ? 'auto' : mode;
    if (mode === 'probe_dk') {
      logMsg('Kiểm tra thử luôn chạy chỉ đọc qua public_get_info để tránh gửi dangkymonhoc nhầm.', 'warn');
    }
    try {
      const { xml } = await retryReadAjax((t) => ajaxPost('public_get_info', 'id=' + enc(param), t), 'Kiểm tra sĩ số', 2);
      const $r = $(xml).find('Result');
      if (!$r.length || $r.find('msg').text() !== 'OK') {
        updateSwapPreview(`Không đọc được bảng nhóm (msg="${$r.find('msg').text()}").`, 'err');
        return;
      }
      const html = $r.find('html').text();
      setLastHtml(html, 'swap_test');
      const res = analyzeSwapTarget(parseHtml(html), target, checkMode, customFull);
      const tag = res.open === true ? 'TRỐNG' : (res.open === false ? 'ĐẦY' : 'KHÔNG RÕ');
      const level = res.open === true ? 'ok' : (res.open === false ? 'warn' : 'err');
      updateSwapPreview(`[${tag}] ${res.reason}${res.rowText ? ' | Dòng: ' + res.rowText.slice(0, 120) : ''}`, level);
      logMsg(`Test đọc sĩ số → [${tag}] ${res.reason}`, level);
    } catch (e) {
      updateSwapPreview(`Lỗi kiểm tra: ${e.message}`, 'err');
      logMsg(`Lỗi kiểm tra thử: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  // --- Helpers kiem tra thuc hanh (co cache) ---
  async function checkHasTh(type, key, path, payload) {
    const cacheKey = `${type}:${key}`;
    if (Object.prototype.hasOwnProperty.call(state.thCache, cacheKey)) return state.thCache[cacheKey];
    const { xml } = await retryReadAjax((t) => ajaxPost(path, payload, t), 'Kiểm tra TH', 2);
    const hasTh = $(xml).find('Result').find('msg').text() === 'OK';
    state.thCache[cacheKey] = hasTh;
    return hasTh;
  }

  // --- Execution: Doi nhom Queue ---
  async function executeDoiNhomOnce(g, roundLabel, timeoutMs) {
    const { xml, jqXHR } = await ajaxPost('doinhom', `idmh=${enc(g.monhoc)}&nhom=${enc(g.nhom)}`, timeoutMs);
    const $r = $(xml).find('Result');
    const err = cleanText($r.find('err').text());
    const daxeplichthi = $r.find('daxeplichthi').text().trim();
    const nhombikhoa = $r.find('nhombikhoa').text().trim();
    const khongthuoc = $r.find('khongthuochedaotao').text().trim();
    const thanhcong = $r.find('thanhcong').text().trim();
    const danhapdiem = $r.find('danhapdiem').text().trim();

    if (err) {
      const isAuthErr = /đăng\s*nhập|login|hết\s*phiên|chưa\s*đăng\s*nhập|phiên\s*làm\s*việc|unauthorized|err_timeout/i.test(err);
      const isDbTimeout = /timeout|quá\s*thời\s*gian|deadlock|busy|quá\s*tải/i.test(err);
      if (isAuthErr) {
        logMsg(`[Nhóm ${g.nhom}] Hết phiên đăng nhập: ${err}`, 'err');
        return { outcome: 'fatal', msg: err };
      }
      if (isDbTimeout) {
        state.lastLagAt = Date.now();
        logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Server DB bận/timeout: ${err} (tự giãn nghỉ)`, 'warn');
        return { outcome: 'transient', msg: err };
      }
      logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Lỗi: ${err}`, 'err');
      return { outcome: 'retry', msg: err };
    }
    if (thanhcong === '1') {
      return { outcome: 'ok', msg: 'Thành công' };
    }
    if (danhapdiem === '1') {
      return { outcome: 'skip_subject', msg: 'Học phần đã nhập điểm' };
    }
    if (daxeplichthi === '1') {
      return { outcome: 'drop', msg: 'Đã xếp lịch thi' };
    }
    if (khongthuoc === '1') {
      return { outcome: 'drop', msg: 'Không thuộc hệ đào tạo' };
    }
    if (nhombikhoa === '1') {
      logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Đang bị khóa — tiếp tục canh.`, 'warn');
      return { outcome: 'retry', msg: 'Bị khóa' };
    }

    const reasons = [];
    const trungtkb = Number($r.find('trungtkb').text());
    const siso = $r.find('si_so_cho_phep').text().trim();
    const tienquyet = Number($r.find('tien_quyet').text());
    if (trungtkb >= 1) reasons.push('Trùng TKB');
    if (siso === '0') reasons.push('Hết sĩ số');
    if (tienquyet > 0) reasons.push('Chưa đạt tiên quyết');
    if (reasons.length) {
      logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Thất bại: ${reasons.join(', ')}`, 'warn');
    } else {
      const rawSnippet = cleanText((jqXHR && jqXHR.responseText) || '').slice(0, 160);
      logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Chưa rõ lý do (XML: ${rawSnippet || 'trống'})`, 'warn');
    }
    if (tienquyet > 0) return { outcome: 'drop', msg: 'Thiếu tiên quyết' };
    return { outcome: 'retry', msg: reasons.join(', ') || 'Chưa rõ' };
  }

  async function runDoiNhomQueueLoop() {
    if (!state.doiQueue.some((d) => d.status === 'pending')) {
      addSelectedToDoiQueue(true);
    }
    const targets = state.doiQueue.filter((d) => d.status === 'pending');
    if (!targets.length) {
      logMsg('Hàng đợi Đổi nhóm trống. Hãy tải nhóm → tích chọn → thêm vào hàng đợi.', 'warn');
      return;
    }

    const mode = document.getElementById('ht-doi-mode').value;
    const checkTh = document.getElementById('ht-check-th').checked;

    if (checkTh) {
      for (const item of targets) {
        for (const g of item.groups) {
          if (state.stopFlag) return;
          if (g.status !== 'pending') continue;
          try {
            const hasTh = await checkHasTh('doi', `${g.monhoc}~^~${g.nhom}`, 'public_get_info_doinhom_thuc_hanh', 'id=' + enc(`${g.monhoc}~^~${g.nhom}`));
            if (hasTh) {
              g.status = 'skip_th';
              logMsg(`[${item.subjectName}] Nhóm ${g.nhom} có thực hành riêng — bỏ qua.`, 'warn');
            }
          } catch (e) {
            if (e.isSessionLost) { beepAlarm(); logMsg('Hết phiên đăng nhập.', 'err'); return; }
            logMsg(`Không kiểm tra được TH nhóm ${g.nhom}: ${e.message} (giữ lại canh).`, 'warn');
          }
          await sleepInterruptible(300);
        }
        if (!item.groups.some((g) => g.status === 'pending')) {
          item.status = 'skipped';
          item.note = 'Chỉ có nhóm TH riêng';
        }
      }
      saveState(); renderDoiQueue();
      if (!state.doiQueue.some((d) => d.status === 'pending')) {
        logMsg('Không còn nhóm lý thuyết thuần nào để đổi tự động.', 'warn');
        return;
      }
    }

    if (!(await waitUntilScheduled())) return;

    const maxRounds = getMaxRounds();
    state.round = 0;
    let errCount = 0;
    const blockRef = { count: 0 };
    let warnedReadOnlyAmbiguous = false;

    while (!state.stopFlag) {
      const pendingItems = state.doiQueue.filter((d) => d.status === 'pending' && d.groups.some((g) => g.status === 'pending'));
      if (!pendingItems.length) {
        const doneCount = state.doiQueue.filter((d) => d.status === 'done').length;
        if (doneCount > 0) {
          logMsg(`HOÀN TẤT HÀNG ĐỢI ĐỔI NHÓM (${doneCount}/${state.doiQueue.length} môn thành công).`, 'ok');
          document.title = `[XONG!] Đã đổi ${doneCount} môn`;
          beepSuccess();
        } else {
          logMsg('Không còn nhóm chờ đổi trong hàng đợi.', 'warn');
        }
        return;
      }

      if (maxRounds > 0 && state.round >= maxRounds) {
        logMsg(`Đã đạt giới hạn ${maxRounds} vòng chạy — tool tự dừng để đảm bảo an toàn.`, 'warn');
        beepAlarm();
        return;
      }
      if (!(await waitIfOffline())) return;

      state.round++;
      const doneSoFar = state.doiQueue.filter((d) => d.status === 'done').length;
      setStatus(`Đổi nhóm V${state.round} (${doneSoFar}/${state.doiQueue.length} xong)`);

      for (const item of pendingItems) {
        if (state.stopFlag) return;
        const activeGroups = item.groups.filter((g) => g.status === 'pending');
        if (!activeGroups.length) { item.status = 'skipped'; continue; }
        const g = activeGroups[item.cursor % activeGroups.length];
        item.cursor++;
        const roundLabel = `V${state.round} · ${item.subjectName.slice(0, 22)}`;

        try {
          if (mode === 'direct') {
            const res = await executeDoiNhomOnce(g, roundLabel, getAdaptiveTimeout(errCount));
            errCount = 0; blockRef.count = 0;
            if (res.outcome === 'ok') {
              g.status = 'done';
              item.status = 'done';
              item.note = `Đã sang nhóm ${g.nhom}`;
              item.groups.forEach((og) => { if (og.status === 'pending') og.status = 'skipped'; });
              saveState(); renderDoiQueue();
              beepSuccess();
              logMsg(`THÀNH CÔNG! Đã đổi "${item.subjectName}" sang Nhóm ${g.nhom}.`, 'ok');
            } else if (res.outcome === 'fatal') {
              beepAlarm(); return;
            } else if (res.outcome === 'skip_subject') {
              item.status = 'skipped';
              item.note = res.msg;
              logMsg(`[${item.subjectName}] ${res.msg} — bỏ qua môn này.`, 'err');
              saveState(); renderDoiQueue();
            } else if (res.outcome === 'drop') {
              g.status = 'skipped';
              g.note = res.msg;
              logMsg(`[${roundLabel} | Nhóm ${g.nhom}] ${res.msg} — loại khỏi hàng chờ.`, 'err');
              if (!item.groups.some((og) => og.status === 'pending')) { item.status = 'skipped'; item.note = res.msg; }
              saveState(); renderDoiQueue();
            } else if (res.outcome === 'transient') {
              errCount++;
            }
          } else {
            // Che do canh chi doc (readonly_alarm hoac readonly_once)
            const { xml, jqXHR } = await ajaxPost('public_get_info_doinhom', 'id=' + enc(item.subjectId), getAdaptiveTimeout(errCount));
            errCount = 0; blockRef.count = 0;
            const $r = $(xml).find('Result');
            if (!$r.length || $r.find('msg').text() !== 'OK') {
              const msg = $r.find('msg').text();
              setLastHtml(jqXHR && jqXHR.responseText, 'doi_poll');
              logMsg(`[${roundLabel}] Chưa đọc được bảng đổi nhóm (msg="${msg}").`, 'warn');
            } else {
              const html = $r.find('html').text();
              setLastHtml(html, 'doi_poll');
              const check = analyzeDoiNhomTarget(parseHtml(html), g);
              if (check.open === true) {
                g.monhoc = check.monhoc || g.monhoc;
                beepSuccess();
                document.title = `[CÓ CHỖ!] Nhóm ${g.nhom} mở`;
                logMsg(`[${roundLabel} | Nhóm ${g.nhom}] PHÁT HIỆN CÓ CHỖ: ${check.reason}`, 'ok');

                let shouldSend = mode === 'readonly_once';
                if (!shouldSend) {
                  const dec = await waitForDoiDecision(`Phát hiện Nhóm ${g.nhom} của "${item.subjectName}" có dấu hiệu mở (${check.reason}). Bấm đổi ngay 1 lần?`);
                  if (dec === 'stop') return;
                  shouldSend = dec === 'exec';
                }
                if (shouldSend) {
                  const res = await executeDoiNhomOnce(g, roundLabel, getAdaptiveTimeout(0));
                  if (res.outcome === 'ok') {
                    g.status = 'done';
                    item.status = 'done';
                    item.note = `Đã sang nhóm ${g.nhom}`;
                    item.groups.forEach((og) => { if (og.status === 'pending') og.status = 'skipped'; });
                    saveState(); renderDoiQueue();
                    beepSuccess();
                    logMsg(`THÀNH CÔNG! Đã đổi "${item.subjectName}" sang Nhóm ${g.nhom}.`, 'ok');
                  } else if (res.outcome === 'fatal') {
                    beepAlarm(); return;
                  } else if (res.outcome === 'skip_subject') {
                    item.status = 'skipped'; item.note = res.msg;
                    saveState(); renderDoiQueue();
                  } else if (res.outcome === 'drop') {
                    g.status = 'skipped'; g.note = res.msg;
                    if (!item.groups.some((og) => og.status === 'pending')) { item.status = 'skipped'; item.note = res.msg; }
                    saveState(); renderDoiQueue();
                  } else {
                    logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Đổi 1 lần chưa được — quay về canh chỉ đọc.`, 'warn');
                  }
                }
              } else if (check.open === false) {
                logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Chưa mở (${check.reason}).`, 'info');
              } else {
                if (!warnedReadOnlyAmbiguous) {
                  warnedReadOnlyAmbiguous = true;
                  logMsg(`[${roundLabel} | Nhóm ${g.nhom}] KHÔNG RÕ trạng thái (${check.reason}). Bấm "Copy HTML mẫu" gửi chỉnh, hoặc chuyển sang "Gửi trực tiếp doinhom" nếu muốn.`, 'warn');
                }
              }
            }
          }
        } catch (e) {
          if (e.isSessionLost) {
            logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
            beepAlarm();
            return;
          }
          if (e.isRateLimit) {
            const mustStop = await handleRateLimitCircuit(e, blockRef);
            if (mustStop) return;
            continue;
          }
          if (e.isTransient) errCount++;
          logMsg(`[${roundLabel} | Nhóm ${g.nhom}] Lỗi: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
        }

        if (!state.stopFlag) await sleepInterruptible(computeNextDelay(errCount));
      }
    }
  }

  // --- Execution: Dang ky moi Multi-course Queue ---
  async function runDangKyQueueLoop() {
    if (!state.dkQueue.some((c) => c.status === 'pending')) {
      addSelectedToDkQueue(true);
    }
    const queue = state.dkQueue.filter((c) => c.status === 'pending');
    if (!queue.length) {
      logMsg('Hàng đợi ĐK mới trống. Hãy tải nhóm → tích chọn → bấm "+ Thêm vào hàng đợi ĐK".', 'warn');
      return;
    }

    const orderMode = document.getElementById('ht-dk-order').value;
    const pauseEach = document.getElementById('ht-dk-pause-each').checked;
    const checkTh = document.getElementById('ht-check-th').checked;

    if (checkTh) {
      for (const course of queue) {
        for (const g of course.groups) {
          if (state.stopFlag) return;
          if (g.status !== 'pending') continue;
          try {
            const hasTh = await checkHasTh('dk', g.id, 'public_get_info_mon_thuc_hanh', 'id=' + enc(g.id));
            if (hasTh) {
              g.status = 'skip_th';
              logMsg(`[${course.name}] "${g.info.slice(0, 45)}" có thực hành riêng — bỏ qua.`, 'warn');
            }
          } catch (e) {
            if (e.isSessionLost) { beepAlarm(); logMsg('Hết phiên đăng nhập.', 'err'); return; }
            logMsg(`Không kiểm tra được TH "${g.info.slice(0, 40)}": ${e.message} (giữ lại thử).`, 'warn');
          }
          await sleepInterruptible(300);
        }
        if (!course.groups.some((g) => g.status === 'pending')) {
          course.status = 'skipped';
          course.note = 'Chỉ có nhóm TH riêng';
        }
      }
      saveState(); renderDkQueue();
      if (!state.dkQueue.some((c) => c.status === 'pending')) {
        logMsg('Không còn nhóm lý thuyết thuần nào trong hàng đợi ĐK.', 'warn');
        return;
      }
    }

    // Kiem tra xac nhan truoc khi chay
    const firstPending = state.dkQueue.find((c) => c.status === 'pending' && c.param);
    if (firstPending) {
      try {
        const cr = await retryReadAjax((t) => ajaxPost('public_check_xacnhan', 'id=' + enc(firstPending.param), t), 'Kiểm tra XN', 2);
        const $cr = $(cr.xml).find('Result');
        if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
          const dec = await waitForDkPause('Phát hiện tài khoản đang có học phần CHƯA XÁC NHẬN — HPU2 có thể chặn đăng ký mới. Hãy mở tab mới xác nhận hết rồi bấm "Tiếp tục".');
          if (dec === 'stop') return;
        }
      } catch (e) {
        if (e.isSessionLost) { beepAlarm(); logMsg('Hết phiên đăng nhập.', 'err'); return; }
      }
    }

    if (!(await waitUntilScheduled())) return;

    const maxRounds = getMaxRounds();
    state.round = 0;
    let errCount = 0;
    const blockRef = { count: 0 };

    while (!state.stopFlag) {
      const pendingCourses = state.dkQueue.filter((c) => c.status === 'pending' && c.groups.some((g) => g.status === 'pending'));
      if (!pendingCourses.length) {
        const doneCount = state.dkQueue.filter((c) => c.status === 'done').length;
        if (doneCount > 0) {
          logMsg(`HOÀN TẤT HÀNG ĐỢI ĐK (${doneCount}/${state.dkQueue.length} học phần thành công). Hãy mở tab mới kiểm tra TKB & xác nhận!`, 'ok');
          document.title = `[XONG!] Đã ĐK ${doneCount} HP`;
          beepSuccess();
        } else {
          logMsg('Hàng đợi không còn học phần chờ đăng ký.', 'warn');
        }
        return;
      }

      if (maxRounds > 0 && state.round >= maxRounds) {
        logMsg(`Đã đạt giới hạn ${maxRounds} vòng chạy — tool tự dừng để đảm bảo an toàn.`, 'warn');
        beepAlarm();
        return;
      }
      if (!(await waitIfOffline())) return;

      state.round++;
      const doneCount = state.dkQueue.filter((c) => c.status === 'done').length;
      setStatus(`ĐK V${state.round} (${doneCount}/${state.dkQueue.length} xong)`);

      const roundList = orderMode === 'sequential' ? [pendingCourses[0]] : pendingCourses;
      for (const course of roundList) {
        if (state.stopFlag) return;
        const activeGroups = course.groups.filter((g) => g.status === 'pending');
        if (!activeGroups.length) { course.status = 'skipped'; continue; }
        const g = activeGroups[course.cursor % activeGroups.length];
        course.cursor++;
        const lbl = `V${state.round} · ${course.name.slice(0, 22)}`;

        let succeededThisCourse = false;
        try {
          const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(g.id), getAdaptiveTimeout(errCount));
          errCount = 0; blockRef.count = 0;
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            g.status = 'done';
            course.status = 'done';
            course.note = `Đã ĐK (${g.info.slice(0, 45)})`;
            course.groups.forEach((og) => { if (og.status === 'pending') og.status = 'skipped'; });
            saveState(); renderDkQueue();
            succeededThisCourse = true;
            beepSuccess();
            const nowDone = state.dkQueue.filter((c) => c.status === 'done').length;
            document.title = `[${nowDone}/${state.dkQueue.length}] Đã ĐK ${course.code}`;
            logMsg(`THÀNH CÔNG (${nowDone}/${state.dkQueue.length})! Đã ĐK "${course.name}" — ${g.info.slice(0, 60)}`, 'ok');
          } else if (msg === 'ERR_TIMEOUT') {
            logMsg('Hết phiên đăng nhập (ERR_TIMEOUT) — hãy đăng nhập lại rồi bấm tiếp.', 'err');
            beepAlarm();
            return;
          } else {
            const decoded = safeDecode(msg) || 'Chưa thành công';
            g.note = decoded;
            logMsg(`[${lbl}] ${decoded}`, 'warn');
          }
        } catch (e) {
          if (e.isSessionLost) {
            logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
            beepAlarm();
            return;
          }
          if (e.isRateLimit) {
            const mustStop = await handleRateLimitCircuit(e, blockRef);
            if (mustStop) return;
            continue;
          }
          if (e.isTransient) errCount++;
          logMsg(`[${lbl}] Lỗi: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
        }

        if (succeededThisCourse) {
          const left = state.dkQueue.filter((c) => c.status === 'pending' && c.groups.some((og) => og.status === 'pending'));
          if (!left.length) continue;

          if (pauseEach) {
            const dec = await waitForDkPause(`Đã đăng ký xong "${course.name}". Hãy kiểm tra/xác nhận ở tab mới rồi bấm "Tiếp tục" cho ${left.length} môn còn lại.`);
            if (dec === 'stop') return;
          } else if (left[0].param) {
            try {
              const cr = await retryReadAjax((t) => ajaxPost('public_check_xacnhan', 'id=' + enc(left[0].param), t), 'Kiểm tra XN', 2);
              const $cr = $(cr.xml).find('Result');
              if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
                logMsg(`Cổng HPU2 yêu cầu xác nhận "${course.name}" trước khi ĐK môn tiếp theo.`, 'warn');
                const dec = await waitForDkPause(`Đã ĐK xong "${course.name}"! Cổng HPU2 đang yêu cầu XÁC NHẬN trước khi ĐK "${left[0].name}". Hãy mở tab mới xác nhận rồi bấm "Tiếp tục".`);
                if (dec === 'stop') return;
              }
            } catch (e) {
              if (e.isSessionLost) { beepAlarm(); logMsg('Hết phiên đăng nhập.', 'err'); return; }
            }
          }
        }

        if (!state.stopFlag) await sleepInterruptible(computeNextDelay(errCount));
      }
    }
  }

  // --- Execution: Xoa -> DK (don le, co khoa an toan khi mang lag) ---
  async function executeSwap(oldCourse, target, rollbackId, allowUnconfirm) {
    if (oldCourse.isConfirmed && allowUnconfirm && oldCourse.unconfirmId) {
      logMsg(`Đang hủy xác nhận HP cũ (${oldCourse.label})...`, 'warn');
      try {
        const { xml } = await ajaxPost('public_xoa_xac_nhan_dangky', 'id=' + enc(oldCourse.unconfirmId), BASE_TIMEOUT_MS);
        const msg = $(xml).find('Result').find('msg').text();
        if (msg !== 'OK') {
          logMsg(`Hủy xác nhận thất bại (msg="${msg}"). DỪNG — CHƯA xóa học phần cũ!`, 'err');
          beepAlarm();
          return { aborted: true };
        }
        oldCourse.isConfirmed = false;
        logMsg('Đã hủy xác nhận học phần cũ.', 'ok');
      } catch (e) {
        logMsg(`Lỗi hủy xác nhận: ${e.message}. DỪNG — CHƯA xóa học phần cũ!`, 'err');
        beepAlarm();
        return { aborted: true };
      }
    }

    logMsg(`Đang gửi lệnh XÓA học phần cũ: ${oldCourse.label}...`, 'warn');
    try {
      const delPayload = serializeFrmMainWithMonHoc(oldCourse.delId);
      const delText = await ajaxPostText('xoamonhoc', delPayload, BASE_TIMEOUT_MS);
      if (isLoginPageHtml(delText) || /ERR_TIMEOUT/i.test(delText)) {
        logMsg('Phát hiện hết phiên khi xóa HP cũ! Hãy mở tab mới kiểm tra ngay!', 'err');
        beepAlarm();
        return { aborted: true };
      }
      logMsg('Đã gửi lệnh xóa HP cũ — đăng ký lớp mới NGAY!', 'warn');
    } catch (e) {
      logMsg(`CẢNH BÁO NGHIÊM TRỌNG: Lỗi mạng khi xóa HP cũ (${e.message}). Server CÓ THỂ vẫn đã xóa — mở tab mới kiểm tra ngay!`, 'err');
      beepAlarm();
      if (rollbackId) showRollbackBox(rollbackId, oldCourse.label);
      return { aborted: true };
    }

    let lastErr = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(target.id), BASE_TIMEOUT_MS);
        const msg = $(xml).find('Result').find('msg').text();
        if (msg === 'OK') {
          logMsg(`THÀNH CÔNG! Đã xóa "${oldCourse.label}" và đăng ký "${target.info}". Hãy mở tab mới kiểm tra và Xác nhận đăng ký!`, 'ok');
          document.title = '[XONG!] Đổi môn thành công';
          beepSuccess();
          return { success: true };
        }
        if (msg === 'ERR_TIMEOUT') {
          logMsg('HẾT PHIÊN (ERR_TIMEOUT) ngay sau khi xóa HP cũ! Đăng nhập lại gấp!', 'err');
          beepAlarm();
          return { droppedOld: true, failedNew: true };
        }
        lastErr = safeDecode(msg) || `msg="${msg}"`;
        logMsg(`[Thử ĐK lần ${attempt}] Chưa thành công: ${lastErr}`, 'err');
      } catch (e) {
        lastErr = e.message;
        logMsg(`[Thử ĐK lần ${attempt}] Lỗi mạng: ${lastErr}`, 'err');
      }
      if (attempt < 2) await sleepInterruptible(MIN_DELAY);
    }

    beepAlarm();
    document.title = '[CẢNH BÁO!] Hụt lớp mới';
    logMsg(`ĐÃ XÓA HP CŨ nhưng CHƯA đăng ký được lớp mới (${lastErr}). Hãy thao tác ngay!`, 'err');
    if (rollbackId) showRollbackBox(rollbackId, oldCourse.label);
    return { droppedOld: true, failedNew: true };
  }

  async function runSwapLoop() {
    const oldIdx = document.getElementById('ht-swap-old').value;
    const oldCourse = oldIdx !== '' ? state.registeredCourses[Number(oldIdx)] : null;
    if (!oldCourse) {
      logMsg('Hãy chọn học phần cũ sẽ bị xóa (bấm "Quét lại" nếu danh sách trống).', 'warn');
      return;
    }

    const detectMode = document.getElementById('ht-swap-detect').value;
    const actionMode = document.getElementById('ht-swap-action').value;
    const allowUnconfirm = document.getElementById('ht-swap-unconfirm').checked;
    const acceptRisk = document.getElementById('ht-swap-accept-risk').checked;
    const rollbackId = cleanText(document.getElementById('ht-swap-rollback').value);
    const customFull = document.getElementById('ht-swap-custom-full').value;
    const param = resolveParamFromCode(document.getElementById('ht-swap-param').value);
    const target = getSelectedSwapTarget();

    if (!target || !target.id) {
      logMsg('Hãy chọn 1 nhóm mục tiêu (hoặc dán ID nhóm muốn đăng ký vào ô thủ công).', 'warn');
      return;
    }
    if (detectMode !== 'probe_dk' && !param) {
      logMsg('Cần nhập Mã HP lớp mong muốn (hoặc id_sv~^~MA_HP) để dò qua public_get_info.', 'warn');
      return;
    }
    if (actionMode === 'auto' && !acceptRisk) {
      logMsg('Chế độ TỰ ĐỘNG XÓA yêu cầu tích ô xác nhận hiểu rõ rủi ro mất cả 2 lớp.', 'err');
      return;
    }
    if (actionMode === 'auto' && (Date.now() - state.lastLagAt < 60000)) {
      logMsg('KHÓA AN TOÀN: Mạng/server vừa gặp lỗi lag/timeout trong 60 giây qua. Tạm chặn Tự động xóa — hãy chuyển sang "Báo chuông & chờ bấm xác nhận" hoặc đợi mạng ổn định.', 'err');
      return;
    }
    if (oldCourse.isConfirmed && !allowUnconfirm) {
      logMsg('Lưu ý: Học phần cũ đang [Đã XN] — HPU2 có thể chặn xóa nếu không hủy xác nhận trước.', 'warn');
    }

    if (document.getElementById('ht-check-th').checked) {
      try {
        const hasTh = await checkHasTh('dk', target.id, 'public_get_info_mon_thuc_hanh', 'id=' + enc(target.id));
        if (hasTh) {
          logMsg('Lớp mục tiêu có tách nhóm thực hành riêng — dừng để tránh xóa môn cũ oan!', 'err');
          return;
        }
      } catch (e) {
        logMsg(`Lỗi kiểm tra TH lớp mục tiêu: ${e.message}`, 'err');
        if (e.isSessionLost) { beepAlarm(); return; }
      }
    }

    if (param) {
      try {
        const { xml } = await retryReadAjax((t) => ajaxPost('public_check_xacnhan', 'id=' + enc(param), t), 'Kiểm tra XN', 2);
        const $cr = $(xml).find('Result');
        if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
          logMsg('Cảnh báo: Còn học phần chưa xác nhận — HPU2 có thể chặn dangkymonhoc!', 'warn');
        }
      } catch (_) {}
    }

    if (!(await waitUntilScheduled())) return;

    const fullRe = parseFullKeywordMatcher(customFull) || /hết\s*sĩ\s*số|hết\s*chỗ|đã\s*đầy|sĩ\s*số|si\s*so|full/i;
    document.getElementById('ht-swap-rollback-box').style.display = 'none';
    const maxRounds = getMaxRounds();
    state.round = 0;
    let errCount = 0;
    const blockRef = { count: 0 };

    while (!state.stopFlag) {
      if (maxRounds > 0 && state.round >= maxRounds) {
        logMsg(`Đã đạt giới hạn ${maxRounds} vòng chạy — tool tự dừng.`, 'warn');
        beepAlarm();
        return;
      }
      if (!(await waitIfOffline())) return;

      state.round++;
      setStatus(`Xóa→ĐK — vòng ${state.round}`);

      let slotFound = false;
      let foundReason = '';

      try {
        if (detectMode === 'probe_dk') {
          const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(target.id), getAdaptiveTimeout(errCount));
          errCount = 0; blockRef.count = 0;
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`ĐĂNG KÝ THÀNH CÔNG TRỰC TIẾP (chưa cần xóa môn cũ)! "${target.info}".`, 'ok');
            document.title = '[XONG!] Đăng ký thành công';
            beepSuccess();
            return;
          }
          if (msg === 'ERR_TIMEOUT') {
            logMsg('Hết phiên đăng nhập (ERR_TIMEOUT) — tool tự dừng.', 'err');
            beepAlarm();
            return;
          }
          const decoded = safeDecode(msg) || `msg="${msg}"`;
          if (!fullRe.test(decoded) && /trùng|tkb|thời\s*khóa\s*biểu|tín\s*chỉ|tin\s*chi/i.test(decoded)) {
            slotFound = true;
            foundReason = `Phản hồi không còn báo hết chỗ: "${decoded}"`;
            updateSwapPreview(`[CÓ THỂ TRỐNG] ${foundReason}`, 'ok');
          } else {
            updateSwapPreview(`[V${state.round} | ĐẦY/CHẶN] ${decoded}`, 'warn');
            logMsg(`[V${state.round} | Probe] ${decoded}`, 'warn');
          }
        } else {
          const { xml } = await ajaxPost('public_get_info', 'id=' + enc(param), getAdaptiveTimeout(errCount));
          errCount = 0; blockRef.count = 0;
          const $r = $(xml).find('Result');
          if (!$r.length || $r.find('msg').text() !== 'OK') {
            const msg = $r.find('msg').text();
            updateSwapPreview(`[V${state.round}] Không đọc được bảng nhóm (msg="${msg}")`, 'err');
            logMsg(`[V${state.round}] public_get_info trả msg="${msg}"`, 'warn');
          } else {
            const html = $r.find('html').text();
            setLastHtml(html, 'swap_poll');
            const res = analyzeSwapTarget(parseHtml(html), target, detectMode, customFull);
            if (res.open === true) {
              slotFound = true;
              foundReason = res.reason;
              updateSwapPreview(`[TRỐNG!] ${res.reason}`, 'ok');
            } else if (res.open === false) {
              updateSwapPreview(`[V${state.round} | ĐẦY] ${res.reason}`, 'warn');
              logMsg(`[V${state.round}] Chưa có chỗ (${res.reason})`, 'info');
            } else {
              updateSwapPreview(`[V${state.round} | KHÔNG RÕ] ${res.reason}`, 'err');
              logMsg(`[V${state.round}] Không xác định được trạng thái — giữ nguyên HP cũ.`, 'warn');
            }
          }
        }
      } catch (e) {
        if (e.isSessionLost) {
          logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
          beepAlarm();
          return;
        }
        if (e.isRateLimit) {
          const mustStop = await handleRateLimitCircuit(e, blockRef);
          if (mustStop) return;
          continue;
        }
        if (e.isTransient) errCount++;
        logMsg(`[V${state.round}] Lỗi: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
      }

      if (slotFound) {
        beepSuccess();
        document.title = '[CÓ CHỖ!] Lớp mục tiêu đang trống';
        logMsg(`PHÁT HIỆN CÓ CHỖ TRỐNG! ${foundReason}`, 'ok');

        const unstableNow = (Date.now() - state.lastLagAt < 60000);
        if (actionMode === 'auto' && !unstableNow) {
          await executeSwap(oldCourse, target, rollbackId, allowUnconfirm);
          return;
        }
        if (actionMode === 'auto' && unstableNow) {
          logMsg('Tự hạ xuống CHỜ XÁC NHẬN vì mạng vừa có dấu hiệu lag/lỗi trong 60s qua.', 'warn');
        }

        const decision = await waitForSwapConfirm(
          `Phát hiện chỗ trống (${foundReason}). Xóa "${oldCourse.label}" và đăng ký "${target.info}" ngay?`
        );
        if (decision === 'exec') {
          await executeSwap(oldCourse, target, rollbackId, allowUnconfirm);
          return;
        }
        if (decision === 'stop') return;
        logMsg('Đã bỏ qua lượt này — tiếp tục canh...', 'warn');
      }

      if (!state.stopFlag) await sleepInterruptible(computeNextDelay(errCount));
    }
  }

  async function startTool() {
    if (state.running) return;
    if (state.activeTab === 'tkb') {
      logMsg('Đang ở tab Thời khóa biểu — hãy chuyển sang tab Đổi nhóm / ĐK mới / Xóa → ĐK để chạy.', 'warn');
      return;
    }
    if (getDelayMs() < 2000) {
      logMsg('Lưu ý: Mức Nghỉ dưới 2000ms có thể làm tăng rủi ro gặp lỗi 429 hoặc bị giới hạn IP khi canh lâu.', 'warn');
    }
    saveState();
    document.title = ORIG_TITLE;
    state.stopFlag = false;
    setRunningUI(true, 'Đang khởi động...');
    await requestWakeLock();
    try {
      if (state.activeTab === 'doi') await runDoiNhomQueueLoop();
      else if (state.activeTab === 'dk') await runDangKyQueueLoop();
      else if (state.activeTab === 'swap') await runSwapLoop();
    } finally {
      hideAllDecisionBoxes();
      releaseWakeLock();
      setRunningUI(false, state.stopFlag ? 'Đã dừng' : 'Sẵn sàng');
    }
  }

  function stopTool() {
    state.stopFlag = true;
    interruptSleep();
    hideAllDecisionBoxes();
    releaseWakeLock();
    logMsg('Đang dừng tool ngay lập tức...', 'warn');
  }

  function copyLastHtml() {
    if (!state.lastHtml) {
      logMsg('Chưa có HTML mẫu. Hãy bấm tải nhóm / CTĐT / kiểm tra thử / TKB trước.', 'warn');
      return;
    }
    const text = maskSensitive(state.lastHtml.slice(0, 6000));
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => logMsg(`Đã copy ${text.length} ký tự (${state.lastHtmlLabel || 'mẫu'}, đã che id_sv nếu bật) vào clipboard.`, 'ok'))
        .catch(() => prompt('Copy đoạn HTML dưới đây:', text));
    } else {
      prompt('Copy đoạn HTML dưới đây:', text);
    }
  }

  function switchTab(tab) {
    state.activeTab = tab;
    ['doi', 'dk', 'swap', 'tkb'].forEach((t) => {
      document.getElementById('ht-tab-' + t).classList.toggle('active', t === tab);
      document.getElementById('ht-pane-' + t).style.display = t === tab ? 'block' : 'none';
    });
    document.getElementById('ht-sniper-controls').style.display = tab === 'tkb' ? 'none' : 'block';

    if (tab === 'swap') {
      if (!state.registeredCourses.length) scanPageRegisteredCourses();
      const dkCode = cleanText(document.getElementById('ht-dk-code').value);
      const swapParam = document.getElementById('ht-swap-param');
      if (swapParam && !swapParam.value && dkCode) swapParam.value = dkCode;
    }
    if (tab === 'tkb') {
      if (!state.wide) setWide(true, true);
      if (!state.hasPersonalTkb) scanPageTkb(true);
    } else if (state.autoWidened) {
      setWide(false, false);
    }
  }

  // --- CSS ---
  const style = el('style', { id: 'hpu2-tool-style', text: `
    #hpu2-tool, #hpu2-tool * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    #hpu2-tool { position: fixed; top: 12px; right: 12px; width: 440px; max-width: calc(100vw - 16px); background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,.48); z-index: 2147483000; font-size: 12.2px; line-height: 1.38; transition: width .15s ease; }
    #hpu2-tool.ht-wide { width: min(94vw, 900px); }
    #hpu2-tool .ht-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 11px; background: #1e293b; border-bottom: 1px solid #334155; border-radius: 10px 10px 0 0; cursor: move; user-select: none; }
    #hpu2-tool .ht-title { font-weight: 700; color: #38bdf8; font-size: 13px; }
    #hpu2-tool .ht-head-btns { display: flex; gap: 5px; }
    #hpu2-tool .ht-body { padding: 9px 11px; max-height: calc(100vh - 58px); overflow-y: auto; }
    #hpu2-tool .ht-tabs { display: flex; gap: 4px; margin-bottom: 9px; }
    #hpu2-tool .ht-tab { flex: 1; padding: 5px 4px; border: 1px solid #334155; background: #1e293b; color: #94a3b8; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 11.5px; white-space: nowrap; }
    #hpu2-tool .ht-tab.active { background: #0284c7; color: #fff; border-color: #0284c7; }
    #hpu2-tool .ht-row { display: flex; gap: 5px; margin-bottom: 6px; align-items: center; flex-wrap: nowrap; }
    #hpu2-tool select, #hpu2-tool input[type="text"], #hpu2-tool input[type="number"], #hpu2-tool textarea { width: 100%; background: #1e293b; color: #f8fafc; border: 1px solid #475569; border-radius: 6px; padding: 4px 7px; font-size: 11.8px; outline: none; margin: 0; }
    #hpu2-tool textarea { resize: vertical; min-height: 40px; font-family: monospace; }
    #hpu2-tool button { background: #334155; color: #f1f5f9; border: 1px solid #475569; border-radius: 6px; padding: 4px 8px; cursor: pointer; font-size: 11.8px; font-weight: 600; white-space: nowrap; }
    #hpu2-tool button:hover:not(:disabled) { background: #475569; }
    #hpu2-tool button:disabled { opacity: .45; cursor: not-allowed; }
    #hpu2-tool .ht-btn-primary { background: #16a34a; border-color: #16a34a; color: #fff; }
    #hpu2-tool .ht-btn-primary:hover:not(:disabled) { background: #15803d; }
    #hpu2-tool .ht-btn-add { background: #0369a1; border-color: #0284c7; color: #fff; }
    #hpu2-tool .ht-btn-add:hover:not(:disabled) { background: #0284c7; }
    #hpu2-tool .ht-btn-danger { background: #dc2626; border-color: #dc2626; color: #fff; }
    #hpu2-tool .ht-btn-warn { background: #b45309; border-color: #f59e0b; color: #fff; }
    #hpu2-tool .ht-btn-icon { padding: 2px 6px; font-size: 11.5px; }
    #hpu2-tool .ht-btn-mini { padding: 2px 5px; font-size: 10.5px; background: #0369a1; border-color: #0284c7; color: #fff; flex-shrink: 0; }
    #hpu2-tool .ht-btn-tiny { padding: 1px 5px; font-size: 10.5px; border-radius: 4px; line-height: 1.25; }
    #hpu2-tool .ht-btn-tiny-del { background: rgba(220,38,38,.25); border-color: #7f1d1d; color: #fca5a5; }
    #hpu2-tool .ht-list { max-height: 120px; overflow-y: auto; background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 5px; margin-bottom: 6px; }
    #hpu2-tool .ht-q-box { max-height: 145px; overflow-y: auto; background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 5px; margin-bottom: 7px; }
    #hpu2-tool .ht-q-card { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 5px 6px; margin-bottom: 5px; }
    #hpu2-tool .ht-q-card:last-child { margin-bottom: 0; }
    #hpu2-tool .ht-q-head { display: flex; justify-content: space-between; align-items: center; gap: 5px; }
    #hpu2-tool .ht-q-title-wrap { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1; }
    #hpu2-tool .ht-q-title { font-weight: 600; font-size: 11.4px; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #hpu2-tool .ht-q-actions { display: flex; gap: 3px; flex-shrink: 0; }
    #hpu2-tool .ht-q-meta { font-size: 10.5px; color: #94a3b8; margin: 2px 0 3px; }
    #hpu2-tool .ht-q-sub { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 10.8px; padding: 1px 0; }
    #hpu2-tool .ht-q-sub span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #hpu2-tool .ht-badge { font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 4px; flex-shrink: 0; }
    #hpu2-tool .ht-badge-pending { background: #334155; color: #cbd5e1; }
    #hpu2-tool .ht-badge-active { background: #0284c7; color: #fff; }
    #hpu2-tool .ht-badge-done { background: #16a34a; color: #fff; }
    #hpu2-tool .ht-badge-skip { background: #475569; color: #cbd5e1; }
    #hpu2-tool .ht-badge-paused { background: #d97706; color: #fff; }
    #hpu2-tool .ht-item { display: flex; gap: 5px; align-items: center; justify-content: space-between; padding: 3px 4px; border-radius: 4px; }
    #hpu2-tool .ht-item:hover { background: #1e293b; }
    #hpu2-tool .ht-item-lbl { display: flex; gap: 5px; align-items: flex-start; cursor: pointer; color: #e2e8f0; margin: 0; font-weight: 400; flex: 1; min-width: 0; font-size: 11.4px; }
    #hpu2-tool .ht-item-lbl input { width: auto; margin-top: 2px; flex-shrink: 0; }
    #hpu2-tool .ht-item-lbl span { word-break: break-word; }
    #hpu2-tool .ht-empty { color: #64748b; font-size: 11px; text-align: center; padding: 8px 5px; }
    #hpu2-tool .ht-empty-light { color: #475569; }
    #hpu2-tool .ht-lbl { color: #94a3b8; font-size: 10.9px; margin: 3px 0 2px; display: block; }
    #hpu2-tool .ht-lbl-row { display: flex; justify-content: space-between; align-items: center; margin: 4px 0 3px; font-size: 11px; color: #94a3b8; }
    #hpu2-tool .ht-note { background: rgba(245, 158, 11, 0.14); border: 1px solid #b45309; color: #fde68a; border-radius: 6px; padding: 5px 7px; font-size: 11px; margin-bottom: 6px; }
    #hpu2-tool .ht-alert-box { background: rgba(22, 163, 74, 0.18); border: 1px solid #22c55e; color: #dcfce7; border-radius: 6px; padding: 6px 7px; font-size: 11.3px; margin-bottom: 7px; }
    #hpu2-tool .ht-pause-box { background: rgba(245, 158, 11, 0.2); border: 1px solid #f59e0b; color: #fef3c7; border-radius: 6px; padding: 6px 7px; font-size: 11.3px; margin-bottom: 7px; }
    #hpu2-tool .ht-rollback-box { background: rgba(220, 38, 38, 0.18); border: 1px solid #ef4444; color: #fee2e2; border-radius: 6px; padding: 6px 7px; font-size: 11.3px; margin-bottom: 7px; }
    #hpu2-tool .ht-preview { background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 5px 7px; font-size: 10.8px; font-family: Consolas, monospace; margin-bottom: 7px; word-break: break-word; min-height: 28px; }
    #hpu2-tool .ht-cfg { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 6px 7px; margin-bottom: 7px; }
    #hpu2-tool .ht-chk-inline { display: flex; align-items: flex-start; gap: 5px; color: #cbd5e1; font-size: 11px; cursor: pointer; margin: 2px 0 0; }
    #hpu2-tool .ht-chk-inline input { width: auto; margin: 2px 0 0; flex-shrink: 0; }
    #hpu2-tool .ht-meta { display: flex; justify-content: space-between; gap: 6px; font-size: 10.6px; color: #94a3b8; margin-bottom: 5px; }
    #hpu2-tool #ht-log { height: 110px; overflow-y: auto; background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 5px; font-family: Consolas, monospace; font-size: 10.8px; }
    #hpu2-tool .ht-log-line { margin-bottom: 2px; word-break: break-word; }
    #hpu2-tool .ht-mini .ht-body { display: none; }
    #hpu2-tool .ht-subtabs { display: flex; gap: 4px; margin-bottom: 7px; }
    #hpu2-tool .ht-subtab { flex: 1; padding: 4px 5px; font-size: 11.2px; background: #1e293b; color: #94a3b8; border: 1px solid #334155; border-radius: 5px; }
    #hpu2-tool .ht-subtab.active { background: #0f766e; color: #fff; border-color: #14b8a6; }
    #hpu2-tool .ht-tkb-card { border: 1px solid #334155; border-radius: 6px; margin-bottom: 7px; overflow: hidden; background: #1e293b; }
    #hpu2-tool .ht-tkb-card-head { display: flex; align-items: center; justify-content: space-between; padding: 4px 7px; font-size: 11.2px; font-weight: 600; color: #e2e8f0; border-bottom: 1px solid #334155; }
    #hpu2-tool .ht-tkb-box { background: #ffffff; color: #0f172a; padding: 5px; overflow: auto; max-height: 360px; font-size: 11px; }
    #hpu2-tool.ht-tkb-split .ht-tkb-box { max-height: 220px; }
    #hpu2-tool .ht-tkb-box table { border-collapse: collapse; width: 100%; background: #ffffff; color: #0f172a; margin: 0; }
    #hpu2-tool .ht-tkb-box th, #hpu2-tool .ht-tkb-box td { border: 1px solid #cbd5e1; padding: 3px 4px; font-size: 10.8px; line-height: 1.3; vertical-align: top; }
    #hpu2-tool .ht-tkb-box th { background: #e2e8f0; color: #0f172a; font-weight: 700; text-align: center; }
    #hpu2-tool .ht-tkb-box img { max-width: 100%; height: auto; }
  ` });
  document.head.appendChild(style);

  // --- UI ---
  const panel = el('div', { id: 'hpu2-tool' }, [
    el('div', { class: 'ht-head', id: 'ht-head' }, [
      el('span', { class: 'ht-title', text: 'HPU2 Credit Tool v1.4' }),
      el('div', { class: 'ht-head-btns' }, [
        el('button', { class: 'ht-btn-icon', text: '⏱', title: 'Đồng bộ giờ server', onclick: syncServerClock }),
        el('button', { class: 'ht-btn-icon', text: '🗑', title: 'Xóa dữ liệu đã lưu (dùng trên máy công cộng)', onclick: clearSavedData }),
        el('button', { id: 'ht-btn-wide', class: 'ht-btn-icon', text: '⤢', title: 'Phóng rộng / Thu nhỏ', onclick: () => setWide(!state.wide, false) }),
        el('button', { class: 'ht-btn-icon', text: '—', title: 'Thu gọn / Mở rộng', onclick: () => panel.classList.toggle('ht-mini') }),
        el('button', { class: 'ht-btn-icon', text: '×', title: 'Đóng tool', onclick: () => teardown() }),
      ]),
    ]),
    el('div', { class: 'ht-body' }, [
      el('div', { class: 'ht-tabs' }, [
        el('button', { id: 'ht-tab-doi', class: 'ht-tab active', text: 'Đổi nhóm', onclick: () => switchTab('doi') }),
        el('button', { id: 'ht-tab-dk', class: 'ht-tab', text: 'ĐK mới', onclick: () => switchTab('dk') }),
        el('button', { id: 'ht-tab-swap', class: 'ht-tab', text: 'Xóa → ĐK', onclick: () => switchTab('swap') }),
        el('button', { id: 'ht-tab-tkb', class: 'ht-tab', text: 'TKB', onclick: () => switchTab('tkb') }),
      ]),

      // Tab Doi nhom
      el('div', { id: 'ht-pane-doi' }, [
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-doi-subject' }),
          el('button', { text: 'Quét lại', onclick: scanPageDoiNhom }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Tải danh sách nhóm', onclick: loadDoiNhomGroups, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('div', { id: 'ht-doi-groups', class: 'ht-list' }, [
          el('div', { class: 'ht-empty', text: 'Chọn môn → bấm "Tải danh sách nhóm".' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-doi-manual-mh', type: 'text', placeholder: 'ID môn (idmh)', style: 'flex:1.1' }),
          el('input', { id: 'ht-doi-manual-nhom', type: 'text', placeholder: 'Nhóm (03)', style: 'flex:0.8' }),
          el('button', { text: 'Thêm tay', onclick: addManualDoiGroup }),
          el('button', { class: 'ht-btn-add', text: '+ Vào hàng đợi', onclick: () => addSelectedToDoiQueue(false) }),
        ]),
        el('span', { class: 'ht-lbl', text: 'Chế độ hoạt động (Đổi nhóm):' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-doi-mode', onchange: saveState }, [
            el('option', { value: 'readonly_alarm', text: 'Chỉ đọc & báo chuông (An toàn nhất)' }),
            el('option', { value: 'readonly_once', text: 'Canh chỉ đọc → Tự gửi doinhom 1 lần khi mở' }),
            el('option', { value: 'direct', text: 'Gửi trực tiếp doinhom (cân nhắc khi canh lâu)' }),
          ]),
        ]),
        el('div', { id: 'ht-doi-action-box', class: 'ht-alert-box', style: 'display:none' }, [
          el('div', { id: 'ht-doi-action-text', style: 'margin-bottom:5px;font-weight:600' }),
          el('div', { class: 'ht-row', style: 'margin-bottom:0' }, [
            el('button', { id: 'ht-doi-action-exec', class: 'ht-btn-primary', text: 'Đổi ngay (1 lần)', style: 'flex:1', onclick: () => { if (state.doiDecisionResolver) state.doiDecisionResolver('exec'); } }),
            el('button', { id: 'ht-doi-action-skip', text: 'Bỏ qua', onclick: () => { if (state.doiDecisionResolver) state.doiDecisionResolver('skip'); } }),
          ]),
        ]),
        el('div', { class: 'ht-lbl-row' }, [
          el('span', { text: 'Hàng đợi Đổi nhóm:' }),
          el('span', { id: 'ht-doi-queue-count', text: '0/0 xong' }),
        ]),
        el('div', { id: 'ht-doi-queue-list', class: 'ht-q-box' }),
      ]),

      // Tab Dang ky moi (Multi-course queue)
      el('div', { id: 'ht-pane-dk', style: 'display:none' }, [
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Tải CTĐT', onclick: loadCtdtList, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-dk-ctdt' }, [el('option', { value: '', text: '-- Chọn học phần CTĐT hoặc nhập mã ở dưới --' })]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-dk-code', type: 'text', placeholder: 'Mã HP (vd: INF208 hoặc id_sv~^~INF208)' }),
          el('button', { text: 'Tải nhóm', onclick: loadDangKyGroups }),
        ]),
        el('div', { id: 'ht-dk-groups', class: 'ht-list' }, [
          el('div', { class: 'ht-empty', text: 'Bấm "Tải nhóm" để chọn các nhóm dự phòng.' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('textarea', { id: 'ht-dk-manual', placeholder: 'Hoặc dán ID nhóm thủ công (mỗi dòng 1 ID)...' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { class: 'ht-btn-add', text: '+ Thêm vào hàng đợi ĐK', style: 'flex:1', onclick: () => addSelectedToDkQueue(false) }),
          el('button', {
            text: 'Xóa môn xong',
            disabled: false,
            onclick: () => {
              state.dkQueue = state.dkQueue.filter((c) => c.status !== 'done');
              saveState(); renderDkQueue();
            },
          }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-dk-order', onchange: saveState, style: 'flex:1' }, [
            el('option', { value: 'round_robin', text: 'Xoay vòng các môn chưa xong (Khuyên dùng)' }),
            el('option', { value: 'sequential', text: 'Ưu tiên lần lượt từng môn từ trên xuống' }),
          ]),
        ]),
        el('label', { class: 'ht-chk-inline', style: 'margin-bottom:5px' }, [
          el('input', { id: 'ht-dk-pause-each', type: 'checkbox', onchange: saveState }),
          el('span', { text: 'Chủ động tạm dừng sau mỗi môn thành công để tôi tự kiểm tra/xác nhận' }),
        ]),
        el('div', { id: 'ht-dk-pause-box', class: 'ht-pause-box', style: 'display:none' }, [
          el('div', { id: 'ht-dk-pause-text', style: 'margin-bottom:5px;font-weight:600' }),
          el('div', { class: 'ht-row', style: 'margin-bottom:0' }, [
            el('button', { id: 'ht-dk-resume-btn', class: 'ht-btn-primary', text: 'Tiếp tục hàng đợi', style: 'flex:1', onclick: () => { if (state.dkPauseResolver) state.dkPauseResolver('resume'); } }),
            el('button', { id: 'ht-dk-pause-stop-btn', class: 'ht-btn-danger', text: 'Dừng hẳn', onclick: () => { if (state.dkPauseResolver) state.dkPauseResolver('stop'); } }),
          ]),
        ]),
        el('div', { class: 'ht-lbl-row' }, [
          el('span', { text: 'Hàng đợi Đăng ký nhiều học phần:' }),
          el('span', { id: 'ht-dk-queue-count', text: '0/0 xong' }),
        ]),
        el('div', { id: 'ht-dk-queue-list', class: 'ht-q-box' }),
      ]),

      // Tab Xoa -> DK (don le)
      el('div', { id: 'ht-pane-swap', style: 'display:none' }, [
        el('div', {
          class: 'ht-note',
          text: 'Cùng 1 môn hãy dùng tab "Đổi nhóm". Tab này luôn chạy đơn lẻ 1 cặp và TỰ KHÓA chế độ tự động khi mạng vừa lag/timeout trong 60s qua.',
        }),
        el('span', { class: 'ht-lbl', text: '1. Học phần cũ sẽ bị xóa khi có chỗ:' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-swap-old' }),
          el('button', { text: 'Quét lại', onclick: scanPageRegisteredCourses }),
        ]),
        el('label', { class: 'ht-chk-inline', style: 'margin-bottom:4px' }, [
          el('input', { id: 'ht-swap-unconfirm', type: 'checkbox', checked: true }),
          el('span', { text: 'Tự hủy xác nhận HP cũ trước khi xóa (nếu [Đã XN])' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-rollback', type: 'text', placeholder: 'ID nhóm cũ để bấm ĐK lại nếu hụt (tùy chọn)', onchange: saveState }),
        ]),

        el('span', { class: 'ht-lbl', text: '2. Lớp mong muốn:' }),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-param', type: 'text', placeholder: 'Mã HP mục tiêu (vd: INF208 hoặc id_sv~^~INF208)', onchange: saveState }),
          el('button', { text: 'Tải nhóm', onclick: loadSwapTargetGroups }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', {
            id: 'ht-swap-target',
            onchange: (e) => {
              const g = state.swapGroups[Number(e.target.value)];
              if (g && g.matchKey) {
                document.getElementById('ht-swap-target-key').value = g.matchKey;
                saveState();
              }
            },
          }, [el('option', { value: '', text: '-- Bấm "Tải nhóm" hoặc dán ID ở dưới --' })]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-target-key', type: 'text', placeholder: 'Từ khóa dòng nhóm', style: 'flex:1', onchange: saveState }),
          el('input', { id: 'ht-swap-target-manual', type: 'text', placeholder: 'ID ĐK thủ công', style: 'flex:1', onchange: saveState }),
        ]),

        el('span', { class: 'ht-lbl', text: '3. Cách dò & hành động:' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-swap-detect', onchange: saveState }, [
            el('option', { value: 'auto', text: 'Đọc sĩ số từ public_get_info (chỉ đọc)' }),
            el('option', { value: 'btn_appear', text: 'Nút chonnhommondangky xuất hiện / hết khóa' }),
            el('option', { value: 'probe_dk', text: 'Dò bằng phản hồi dangkymonhoc' }),
          ]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-custom-full', type: 'text', placeholder: 'Từ khóa/regex coi là ĐẦY (tùy chọn, vd: 50/50)', onchange: saveState }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-swap-action', onchange: syncSwapRiskUI }, [
            el('option', { value: 'confirm', text: 'Báo chuông & chờ bấm xác nhận mới xóa (An toàn)' }),
            el('option', { value: 'auto', text: 'Tự động xóa HP cũ → ĐK lớp mới ngay' }),
          ]),
        ]),
        el('label', { id: 'ht-swap-risk-wrap', class: 'ht-chk-inline', style: 'display:none;margin-bottom:5px;color:#fca5a5' }, [
          el('input', { id: 'ht-swap-accept-risk', type: 'checkbox' }),
          el('span', { text: 'Tôi hiểu rủi ro có thể mất cả 2 lớp nếu hết chỗ hoặc lag giữa 2 lệnh' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Kiểm tra thử 1 lần', onclick: testSwapCheckOnce, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('div', { id: 'ht-swap-preview', class: 'ht-preview', text: 'Chưa kiểm tra sĩ số lớp mục tiêu.' }),

        el('div', { id: 'ht-swap-confirm-box', class: 'ht-alert-box', style: 'display:none' }, [
          el('div', { id: 'ht-swap-confirm-text', style: 'margin-bottom:5px;font-weight:600' }),
          el('div', { class: 'ht-row', style: 'margin-bottom:0' }, [
            el('button', { class: 'ht-btn-warn', text: 'XÓA CŨ & ĐK NGAY', style: 'flex:1', onclick: () => { if (state.swapDecisionResolver) state.swapDecisionResolver('exec'); } }),
            el('button', { text: 'Bỏ qua', onclick: () => { if (state.swapDecisionResolver) state.swapDecisionResolver('skip'); } }),
          ]),
        ]),
        el('div', { id: 'ht-swap-rollback-box', class: 'ht-rollback-box', style: 'display:none' }, [
          el('div', { id: 'ht-swap-rollback-text', style: 'margin-bottom:5px' }),
          el('button', { id: 'ht-swap-rollback-btn', class: 'ht-btn-danger', text: 'Thử ĐK lại lớp cũ', style: 'width:100%' }),
        ]),
      ]),

      // Tab Thoi khoa bieu
      el('div', { id: 'ht-pane-tkb', style: 'display:none' }, [
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Quét TKB trang', onclick: () => { scanPageTkb(false); setTkbView(state.hasGroupTkb && state.tkbView === 'both' ? 'both' : 'personal'); }, style: 'flex:1' }),
          el('button', { text: 'Mở TKB trường', onclick: () => openOfficialTkb('new') }),
          el('button', { text: 'Bản in', onclick: () => openOfficialTkb('in') }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-tkb-group-id', type: 'text', placeholder: 'Nhập ID nhóm xem qua get_tkb...' }),
          el('button', { text: 'Xem TKB nhóm', onclick: () => viewGroupTkb(document.getElementById('ht-tkb-group-id').value) }),
        ]),
        el('div', { class: 'ht-subtabs' }, [
          el('button', { id: 'ht-tkb-mode-personal', class: 'ht-subtab active', text: 'TKB của tôi', onclick: () => setTkbView('personal') }),
          el('button', { id: 'ht-tkb-mode-group', class: 'ht-subtab', text: 'TKB nhóm', onclick: () => setTkbView('group') }),
          el('button', { id: 'ht-tkb-mode-both', class: 'ht-subtab', text: 'Xem cả 2', onclick: () => setTkbView('both') }),
        ]),
        el('div', { id: 'ht-tkb-personal-card', class: 'ht-tkb-card' }, [
          el('div', { class: 'ht-tkb-card-head' }, [
            el('span', { id: 'ht-tkb-personal-title', text: 'TKB của tôi' }),
            el('button', { class: 'ht-btn-icon', text: '↻', title: 'Quét lại TKB', onclick: () => scanPageTkb(false) }),
          ]),
          el('div', { id: 'ht-tkb-personal-body', class: 'ht-tkb-box' }, [
            el('div', { class: 'ht-empty ht-empty-light', text: 'Bấm "Quét TKB trang" để hiển thị Thời khóa biểu sinh viên.' }),
          ]),
        ]),
        el('div', { id: 'ht-tkb-group-card', class: 'ht-tkb-card', style: 'display:none' }, [
          el('div', { class: 'ht-tkb-card-head' }, [
            el('span', { id: 'ht-tkb-group-title', text: 'TKB nhóm (chưa chọn)' }),
            el('button', {
              class: 'ht-btn-icon',
              text: '×',
              onclick: () => {
                state.hasGroupTkb = false;
                document.getElementById('ht-tkb-group-title').textContent = 'TKB nhóm (chưa chọn)';
                document.getElementById('ht-tkb-group-body').innerHTML = '';
                document.getElementById('ht-tkb-group-body').appendChild(el('div', {
                  class: 'ht-empty ht-empty-light',
                  text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / ĐK mới.',
                }));
              },
            }),
          ]),
          el('div', { id: 'ht-tkb-group-body', class: 'ht-tkb-box' }, [
            el('div', { class: 'ht-empty ht-empty-light', text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / ĐK mới.' }),
          ]),
        ]),
      ]),

      // Cau hinh chung
      el('div', { id: 'ht-sniper-controls' }, [
        el('div', { class: 'ht-cfg' }, [
          el('div', { class: 'ht-row', style: 'margin-bottom:4px' }, [
            el('div', { style: 'flex:1' }, [
              el('span', { class: 'ht-lbl', text: 'Nghỉ (≥1200ms):', style: 'margin-top:0' }),
              el('input', { id: 'ht-delay', type: 'number', value: String(DEFAULT_DELAY), min: String(MIN_DELAY), step: '100', onchange: saveState }),
            ]),
            el('div', { style: 'flex:0.8' }, [
              el('span', { class: 'ht-lbl', text: 'Jitter (ms):', style: 'margin-top:0' }),
              el('input', { id: 'ht-jitter', type: 'number', value: String(DEFAULT_JITTER), min: '0', step: '100', onchange: saveState }),
            ]),
            el('div', { style: 'flex:0.8' }, [
              el('span', { class: 'ht-lbl', text: 'Max vòng (0=∞):', style: 'margin-top:0' }),
              el('input', { id: 'ht-max-rounds', type: 'number', value: String(DEFAULT_MAX_ROUNDS), min: '0', step: '50', onchange: saveState }),
            ]),
            el('div', { style: 'flex:1' }, [
              el('span', { class: 'ht-lbl', text: 'Hẹn (HH:MM:SS):', style: 'margin-top:0' }),
              el('input', { id: 'ht-time', type: 'text', placeholder: 'Chạy ngay', onchange: saveState }),
            ]),
          ]),
          el('label', { class: 'ht-chk-inline' }, [
            el('input', { id: 'ht-check-th', type: 'checkbox', checked: true, onchange: saveState }),
            el('span', { text: 'Tự kiểm tra & bỏ qua nhóm có tách thực hành riêng' }),
          ]),
          el('label', { class: 'ht-chk-inline' }, [
            el('input', { id: 'ht-wakelock', type: 'checkbox', checked: true, onchange: saveState }),
            el('span', { text: 'Giữ màn hình sáng khi chạy (Wake Lock)' }),
          ]),
          el('label', { class: 'ht-chk-inline' }, [
            el('input', { id: 'ht-mask-log', type: 'checkbox', checked: true, onchange: saveState }),
            el('span', { text: 'Tự che id_sv trong log & HTML mẫu khi copy' }),
          ]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { id: 'ht-start', class: 'ht-btn-primary', text: 'Bắt đầu săn', style: 'flex:1', onclick: startTool }),
          el('button', { id: 'ht-stop', class: 'ht-btn-danger', text: 'Dừng', disabled: true, onclick: stopTool }),
          el('button', { text: 'Tải lại trang', onclick: () => location.reload() }),
        ]),
      ]),

      el('div', { class: 'ht-meta' }, [
        el('span', { id: 'ht-status', text: 'Sẵn sàng' }),
        el('span', { id: 'ht-net-hint', text: 'Mạng: Online' }),
        el('span', { id: 'ht-clock-hint', text: 'Lệch giờ: chưa đo' }),
      ]),
      el('div', { id: 'ht-log' }),
    ]),
  ]);
  document.body.appendChild(panel);

  // Keo tha panel
  (function makeDraggable() {
    const head = document.getElementById('ht-head');
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const rect = panel.getBoundingClientRect();
      panel.style.right = 'auto';
      panel.style.left = rect.left + 'px';
      panel.style.top = rect.top + 'px';
      sx = e.clientX; sy = e.clientY;
      ox = rect.left; oy = rect.top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = Math.max(0, Math.min(window.innerWidth - 120, ox + (e.clientX - sx))) + 'px';
      panel.style.top = Math.max(0, Math.min(window.innerHeight - 40, oy + (e.clientY - sy))) + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  })();

  // Window listeners & teardown
  const onBeforeUnload = (e) => {
    if (state.running) {
      saveState();
      e.preventDefault();
      e.returnValue = '';
    }
  };
  const onOnline = () => { updateNetHint(); logMsg('Trình duyệt đã có mạng trở lại.', 'ok'); };
  const onOffline = () => { updateNetHint(); logMsg('Trình duyệt vừa mất kết nối mạng.', 'err'); };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  function teardown() {
    stopTool();
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    document.title = ORIG_TITLE;
    panel.remove();
    style.remove();
    window.__hpu2ToolTeardown = null;
  }
  window.__hpu2ToolTeardown = teardown;

  // Init
  detectIdSv();
  loadState();
  syncSwapRiskUI();
  updateNetHint();
  scanPageDoiNhom();
  scanPageRegisteredCourses();
  scanPageTkb(true);
  renderDoiQueue();
  renderDkQueue();
  logMsg('HPU2 Credit Tool v1.4 sẵn sàng (có hàng đợi đa môn, cầu dao ngắt 429/403 & tự lưu cấu hình).', 'ok');
})();
