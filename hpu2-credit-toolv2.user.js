// ==UserScript==
// @name         HPU2 Credit Tool
// @namespace    https://github.com/tth-tatranhung/tool
// @version      1.2
// @description  Ho tro san slot doi nhom, dang ky hoc phan, canh nha cho xoa cu DK moi va xem thoi khoa bieu tren cong HPU2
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

  const oldPanel = document.getElementById('hpu2-tool');
  if (oldPanel) oldPanel.remove();
  const oldStyle = document.getElementById('hpu2-tool-style');
  if (oldStyle) oldStyle.remove();

  const BASE = `${location.origin}/sinhvien/dangkyhocphan/dangky/`;
  const MIN_DELAY = 800;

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
    dkCtdt: [],
    dkGroups: [],
    registeredCourses: [],
    swapGroups: [],
    swapDecisionResolver: null,
    lastHtml: '',
    lastHtmlLabel: '',
    serverOffsetMs: null,
    round: 0,
  };

  // --- Helpers ---
  const enc = (v) => encodeURIComponent(String(v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cleanText = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  function safeDecode(s) {
    if (!s) return '';
    let out = String(s);
    try { out = decodeURI(out); } catch (_) {}
    return cleanText(out.replace(/<br\s*\/?>/gi, ' | ').replace(/<[^>]*>/g, ' '));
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

  function buildAjaxError(path, jqXHR, textStatus, errorThrown) {
    const respText = (jqXHR && jqXHR.responseText) || '';
    if (respText) setLastHtml(respText, `error:${path}`);
    const status = (jqXHR && jqXHR.status) || 0;
    const code = status ? ` (${status})` : '';
    const err = new Error(`${textStatus || 'Lỗi mạng'}${code}${errorThrown ? ': ' + errorThrown : ''}`);
    err.status = status;
    err.textStatus = textStatus || '';
    err.isSessionLost = textStatus === 'parsererror' && isLoginPageHtml(respText);
    err.isTransient = (
      textStatus === 'timeout' ||
      status === 0 ||
      status === 429 ||
      (status >= 500 && status <= 504)
    );
    return err;
  }

  function ajaxPost(path, dataStr, timeout = 15000) {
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

  function ajaxPostText(path, dataStr, timeout = 15000) {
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

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.setAttribute('style', v);
      else if (k === 'checked' || k === 'disabled') node[k] = Boolean(v);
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
      text: `[${ts}] ${msg}`,
    });
    logBox.appendChild(line);
    while (logBox.children.length > 220) logBox.removeChild(logBox.firstChild);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function logHtmlDebug(label, html) {
    const doc = parseHtml(html);
    const trCount = doc.querySelectorAll('tr').length;
    const inputCount = doc.querySelectorAll('input').length;
    const acts = [...doc.querySelectorAll('[onclick], [onchange], a[href*="javascript"]')].slice(0, 4)
      .map((n) => cleanText(getActionAttr(n)).slice(0, 90));
    logMsg(`[Debug ${label}] len=${String(html || '').length}, tr=${trCount}, input=${inputCount}`, 'warn');
    if (acts.length) logMsg(`[Mẫu sự kiện] ${acts.join(' || ')}`, 'warn');
  }

  function updateClockHint() {
    const hint = document.getElementById('ht-clock-hint');
    if (!hint) return;
    if (state.serverOffsetMs === null) {
      hint.textContent = 'Lệch giờ server: chưa đo';
    } else {
      const sec = (state.serverOffsetMs / 1000).toFixed(1);
      hint.textContent = `Lệch giờ server: ${Number(sec) >= 0 ? '+' : ''}${sec}s`;
    }
  }

  function setRunningUI(running, statusText) {
    state.running = running;
    const status = document.getElementById('ht-status');
    const startBtn = document.getElementById('ht-start');
    const stopBtn = document.getElementById('ht-stop');
    if (status) status.textContent = statusText || (running ? 'Đang chạy...' : 'Sẵn sàng');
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
    const val = parseInt(input && input.value, 10);
    if (Number.isNaN(val) || val < MIN_DELAY) {
      if (input) input.value = String(MIN_DELAY);
      return MIN_DELAY;
    }
    return val;
  }

  function getJitterMs() {
    const input = document.getElementById('ht-jitter');
    const val = parseInt(input && input.value, 10);
    if (Number.isNaN(val) || val < 0) {
      if (input) input.value = '0';
      return 0;
    }
    return Math.min(5000, val);
  }

  function computeNextDelay(errCount) {
    const base = getDelayMs();
    const jitter = getJitterMs();
    const extra = jitter > 0 ? Math.floor(Math.random() * (jitter + 1)) : 0;
    if (errCount > 0) {
      return Math.min(8000, Math.round(base * Math.pow(1.5, Math.min(errCount, 5)))) + extra;
    }
    return base + extra;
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
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Chờ mở: ${Math.ceil(remain / 1000)}s`;
      await sleep(Math.min(250, remain));
    }
    return false;
  }

  function resolveParamFromCode(raw) {
    const v = cleanText(raw);
    if (!v) return '';
    if (v.includes('~^~')) return v;
    const idSv = ($('#id_sv').val() || '').trim();
    if (!idSv) return '';
    return `${idSv}~^~${v}`;
  }

  // --- Parsers ---
  function extractTkbIdFromRow(tr) {
    if (!tr) return '';
    let tkbId = '';
    tr.querySelectorAll('[onclick], a[href*="chonnhomxemtkb"]').forEach((n) => {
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

  function parseDoiNhomGroups(html) {
    const doc = parseHtml(html);
    const found = new Map();
    doc.querySelectorAll('[onclick], [onchange], a[href*="doinhom"]').forEach((node) => {
      const m = getActionAttr(node).match(/doinhom\s*\(\s*(['"]?)([^,'"\)]+)\1\s*,\s*(['"]?)([^,'"\)]+)\3\s*\)/i);
      if (!m) return;
      const monhoc = m[2].trim();
      const nhom = m[4].trim();
      const key = `${monhoc}||${nhom}`;
      if (found.has(key)) return;
      const tr = node.closest('tr');
      const info = tr ? cleanText(tr.textContent).slice(0, 140) : `Nhóm ${nhom}`;
      const tkbId = extractTkbIdFromRow(tr);
      found.set(key, { monhoc, nhom, info, tkbId });
    });
    return [...found.values()];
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
        text: 'Chưa tách được nhóm tự động. Xem dòng [Debug] bên dưới hoặc bấm "Copy HTML mẫu" gửi lại để chỉnh.',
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

  // --- Seat Detection for Swap ---
  function expandRowCells(tr) {
    const out = [];
    [...tr.children].forEach((cell) => {
      const span = Math.max(1, parseInt(cell.getAttribute('colspan'), 10) || 1);
      const txt = cleanText(cell.textContent);
      for (let k = 0; k < span; k++) out.push(txt);
    });
    return out;
  }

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

    const isTriggerDisabled = Boolean(
      trigger && (
        trigger.disabled ||
        trigger.hasAttribute('disabled') ||
        /\bdisabled\b/i.test(trigger.className || '')
      )
    );

    if (mode === 'btn_appear') {
      const hasActiveAction = Boolean(
        trigger &&
        /chonnhommondangky/i.test(getActionAttr(trigger)) &&
        !isTriggerDisabled
      );
      return {
        open: hasActiveAction,
        rowText,
        reason: hasActiveAction
          ? `Có nút/lệnh chonnhommondangky hoạt động (${matchedBy})`
          : `Chưa thấy nút chọn nhóm khả dụng (${matchedBy})`,
      };
    }

    // auto mode: uu tien cot header -> ty le X/Y -> trang thai nut
    if (/hết\s*sĩ\s*số|hết\s*chỗ|đã\s*đầy/i.test(rowText)) {
      return { open: false, rowText, reason: 'Dòng ghi Hết sĩ số / Đã đầy' };
    }

    const table = row.closest('table');
    const cells = expandRowCells(row);
    let colRem = -1, colCap = -1, colReg = -1;
    if (table) {
      const rows = [...table.querySelectorAll('tr')].slice(0, 4);
      for (const r of rows) {
        if (r === row || r.querySelector('tr')) continue;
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
        return {
          open: rem > 0,
          rowText,
          reason: `Cột Còn lại = ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})`,
        };
      }
    }

    if (colCap >= 0 && colReg >= 0 && cells[colCap] !== undefined && cells[colReg] !== undefined) {
      const mCap = cells[colCap].match(/(\d+)/);
      const mReg = cells[colReg].match(/(\d+)/);
      if (mCap && mReg) {
        const cap = Number(mCap[1]);
        const reg = Number(mReg[1]);
        const rem = cap - reg;
        return {
          open: rem > 0,
          rowText,
          reason: `Đã ĐK ${reg}/${cap} -> còn ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})`,
        };
      }
    }

    for (const c of cells) {
      const m = c.match(/^(\d{1,3})\s*\/\s*(\d{1,3})$/);
      if (m) {
        const reg = Number(m[1]);
        const cap = Number(m[2]);
        if (cap > 0 && reg <= cap) {
          const rem = cap - reg;
          return {
            open: rem > 0,
            rowText,
            reason: `Ô sĩ số ${reg}/${cap} -> còn ${rem} (${rem > 0 ? 'CÓ CHỖ' : 'ĐẦY'})`,
          };
        }
      }
    }

    if (isTriggerDisabled) {
      return { open: false, rowText, reason: 'Nút chọn nhóm đang bị khóa (disabled)' };
    }

    return {
      open: null,
      rowText,
      reason: 'Không tự đọc được cột sĩ số/còn lại (hãy thử chế độ "Nút xuất hiện" hoặc "Copy HTML mẫu" gửi chỉnh)',
    };
  }

  function updateSwapPreview(text, level = 'info') {
    const box = document.getElementById('ht-swap-preview');
    if (!box) return;
    const colors = { info: '#cbd5e1', ok: '#4ade80', warn: '#fbbf24', err: '#f87171' };
    box.style.color = colors[level] || colors.info;
    box.textContent = text;
  }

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

  function hideSwapConfirmBox() {
    const box = document.getElementById('ht-swap-confirm-box');
    if (box) box.style.display = 'none';
    if (state.swapDecisionResolver) {
      const fn = state.swapDecisionResolver;
      state.swapDecisionResolver = null;
      fn('stop');
    }
  }

  function showRollbackBox(rollbackId, oldLabel) {
    const box = document.getElementById('ht-swap-rollback-box');
    const btn = document.getElementById('ht-swap-rollback-btn');
    const txt = document.getElementById('ht-swap-rollback-text');
    if (!box || !btn) return;
    if (txt) txt.textContent = `Đã xóa "${oldLabel}" nhưng hụt lớp mới. Bấm để thử ĐK lại ID cũ: ${rollbackId}`;
    btn.onclick = async () => {
      btn.disabled = true;
      logMsg(`Đang thử đăng ký lại lớp cũ (${rollbackId})...`, 'warn');
      try {
        const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(rollbackId), 15000);
        const msg = $(xml).find('Result').find('msg').text();
        if (msg === 'OK') {
          logMsg('ĐÃ ĐĂNG KÝ LẠI LỚP CŨ THÀNH CÔNG! Hãy F5 kiểm tra.', 'ok');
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
      if (node && !node.closest('#hpu2-tool') && node.querySelector('table')) {
        return node;
      }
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

      const dayPatterns = [
        /Thứ\s*2|Thứ\s*hai|\bT2\b/i,
        /Thứ\s*3|Thứ\s*ba|\bT3\b/i,
        /Thứ\s*4|Thứ\s*tư|\bT4\b/i,
        /Thứ\s*5|Thứ\s*năm|\bT5\b/i,
        /Thứ\s*6|Thứ\s*sáu|\bT6\b/i,
        /Thứ\s*7|Thứ\s*bảy|\bT7\b/i,
        /Chủ\s*nhật|\bCN\b/i,
      ];
      dayPatterns.forEach((re) => { if (re.test(text)) score += 5; });

      if (/\bTiết\b|\bBuổi\b/i.test(text)) score += 6;
      if (/\bSáng\b/i.test(text) && /\bChiều\b/i.test(text)) score += 5;
      if (/tkb|thoikhoabieu|thoi_khoa_bieu/i.test(`${tbl.id} ${tbl.className}`)) score += 8;

      const prevText = tbl.previousElementSibling ? cleanText(tbl.previousElementSibling.textContent) : '';
      const parentId = tbl.parentElement ? `${tbl.parentElement.id} ${tbl.parentElement.className}` : '';
      if (/thời\s*khóa\s*biểu|tkb/i.test(`${prevText} ${parentId}`)) score += 6;

      if (score > bestScore) {
        bestScore = score;
        bestNode = tbl;
      }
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
        text: 'Chưa thấy bảng Thời khóa biểu sinh viên trong trang. Hãy kéo xuống mở mục "Thời khóa biểu sinh viên" trên web rồi bấm "Quét TKB trang", hoặc bấm "Mở TKB trường".',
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

    logMsg(`Đang tải TKB nhóm (get_tkb: ${id.slice(0, 30)})...`);
    try {
      const { xml, jqXHR } = await ajaxPost('get_tkb', 'id=' + enc(id));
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
      const nhom = cleanText($r.find('nhom').text()) || fallbackLabel || id;
      setLastHtml(html, 'get_tkb');

      const box = document.getElementById('ht-tkb-group-body');
      const title = document.getElementById('ht-tkb-group-title');
      if (title) title.textContent = `TKB nhóm: ${nhom}`;
      if (box) {
        box.innerHTML = '';
        box.appendChild(sanitizeToFragment(html));
      }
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

  // --- API Actions ---
  async function loadDoiNhomGroups() {
    const sel = document.getElementById('ht-doi-subject');
    const id = (sel && sel.value) || '';
    if (!id) {
      logMsg('Chưa chọn môn để tải danh sách nhóm (hoặc chưa quét thấy nút Đổi nhóm).', 'warn');
      return;
    }
    logMsg('Đang tải danh sách nhóm đổi...');
    try {
      const { xml, jqXHR } = await ajaxPost('public_get_info_doinhom', 'id=' + enc(id));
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
      state.doiGroups = parseDoiNhomGroups(html);
      renderCheckList(
        'ht-doi-groups',
        state.doiGroups,
        (g) => `[Nhóm ${g.nhom}] ${g.info}`,
        (g) => `${g.monhoc}||${g.nhom}`
      );
      const monName = cleanText($r.find('monhoc').text());
      logMsg(`Đã tải ${state.doiGroups.length} nhóm${monName ? ' cho ' + monName : ''}.`, state.doiGroups.length ? 'ok' : 'warn');
      if (!state.doiGroups.length) logHtmlDebug('doinhom', html);
    } catch (e) {
      logMsg(`Lỗi tải nhóm đổi: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  async function loadCtdtList() {
    logMsg('Đang tải danh sách học phần CTĐT...');
    try {
      const { xml, jqXHR } = await ajaxPost('public_get_info_hoc_phan_ctdt', '');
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

  function resolveDkParam() {
    const manualCode = cleanText(document.getElementById('ht-dk-code').value);
    if (manualCode) return resolveParamFromCode(manualCode);
    const selVal = document.getElementById('ht-dk-ctdt').value;
    if (selVal !== '') {
      const it = state.dkCtdt[Number(selVal)];
      if (it) {
        if (it.idParam) return it.idParam;
        return resolveParamFromCode(it.ma);
      }
    }
    return '';
  }

  async function loadDangKyGroups() {
    const param = resolveDkParam();
    if (!param) {
      logMsg('Hãy nhập mã HP (hoặc chọn trong CTĐT). Nếu trang không có #id_sv, hãy nhập dạng id_sv~^~MA_HP.', 'warn');
      return;
    }
    logMsg('Đang kiểm tra trạng thái xác nhận học phần...');
    try {
      const checkRes = await ajaxPost('public_check_xacnhan', 'id=' + enc(param));
      const $cr = $(checkRes.xml).find('Result');
      if (!$cr.length || $cr.find('msg').text() !== 'OK') {
        logMsg(`Không kiểm tra được trạng thái xác nhận (msg="${$cr.find('msg').text()}").`, 'err');
        return;
      }
      if (Number($cr.find('xacnhan_all').text()) <= 0) {
        logMsg('Chưa xác nhận hết các học phần đã đăng ký! Cổng HPU2 chặn đăng ký mới cho đến khi xác nhận xong.', 'err');
        return;
      }

      logMsg('Đang tải danh sách nhóm học phần...');
      const { xml, jqXHR } = await ajaxPost('public_get_info', 'id=' + enc(param));
      const $r = $(xml).find('Result');
      if (!$r.length) {
        setLastHtml(jqXHR && jqXHR.responseText, 'public_get_info');
        logMsg('Phản hồi public_get_info không có thẻ <Result>.', 'err');
        return;
      }
      const msg = $r.find('msg').text();
      if (msg === 'Exist') {
        logMsg('Mã học phần không tồn tại.', 'err');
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
      renderCheckList(
        'ht-dk-groups',
        state.dkGroups,
        (g) => g.info,
        (g) => g.id
      );
      const monName = cleanText($r.find('monhoc').text());
      logMsg(`Đã tải ${state.dkGroups.length} nhóm${monName ? ' cho ' + monName : ''}.`, state.dkGroups.length ? 'ok' : 'warn');
      if (!state.dkGroups.length) logHtmlDebug('dangky', html);
    } catch (e) {
      logMsg(`Lỗi tải nhóm đăng ký: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  async function loadSwapTargetGroups() {
    const raw = document.getElementById('ht-swap-param').value;
    const param = resolveParamFromCode(raw);
    if (!param) {
      logMsg('Hãy nhập mã HP lớp mong muốn (vd: INF208 hoặc id_sv~^~INF208).', 'warn');
      return;
    }
    logMsg('Đang tải danh sách nhóm lớp mong muốn...');
    try {
      const checkRes = await ajaxPost('public_check_xacnhan', 'id=' + enc(param));
      const $cr = $(checkRes.xml).find('Result');
      if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
        logMsg('Lưu ý: Còn học phần chưa xác nhận trên tài khoản — HPU2 có thể chặn đăng ký mới!', 'warn');
      }

      const { xml, jqXHR } = await ajaxPost('public_get_info', 'id=' + enc(param));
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
          state.swapGroups.forEach((g, idx) => {
            sel.appendChild(el('option', { value: String(idx), text: g.info }));
          });
          const keyInput = document.getElementById('ht-swap-target-key');
          if (keyInput && state.swapGroups[0].matchKey) {
            keyInput.value = state.swapGroups[0].matchKey;
          }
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
    if (manualId) {
      return { id: manualId, info: `ID: ${manualId}`, matchKey };
    }
    const selVal = document.getElementById('ht-swap-target').value;
    if (selVal !== '') {
      const g = state.swapGroups[Number(selVal)];
      if (g) {
        return { id: g.id, info: g.info, matchKey: matchKey || g.matchKey || '' };
      }
    }
    return null;
  }

  async function testSwapCheckOnce() {
    const param = resolveParamFromCode(document.getElementById('ht-swap-param').value);
    const target = getSelectedSwapTarget();
    const mode = document.getElementById('ht-swap-detect').value;
    const customFull = document.getElementById('ht-swap-custom-full').value;
    if (!param) {
      logMsg('Hãy nhập mã HP ở ô "Mã HP lớp mong muốn" trước khi kiểm tra thử.', 'warn');
      return;
    }
    if (!target) {
      logMsg('Hãy chọn 1 nhóm mục tiêu hoặc nhập ID/từ khóa nhận diện dòng.', 'warn');
      return;
    }
    const checkMode = mode === 'probe_dk' ? 'auto' : mode;
    if (mode === 'probe_dk') {
      logMsg('Chế độ kiểm tra thử luôn chạy chỉ đọc qua public_get_info để tránh gửi dangkymonhoc nhầm.', 'warn');
    }
    try {
      const { xml } = await ajaxPost('public_get_info', 'id=' + enc(param));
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
      logMsg(`Test đọc sĩ số -> [${tag}] ${res.reason}`, level);
    } catch (e) {
      updateSwapPreview(`Lỗi kiểm tra: ${e.message}`, 'err');
      logMsg(`Lỗi kiểm tra thử: ${e.message}`, 'err');
      if (e.isSessionLost) beepAlarm();
    }
  }

  // --- Snipers ---
  async function runDoiNhomLoop() {
    const chks = [...document.querySelectorAll('#ht-doi-groups input[type="checkbox"]:checked')];
    let queue = chks
      .map((c) => state.doiGroups[Number(c.getAttribute('data-idx'))])
      .filter(Boolean);
    if (!queue.length) {
      logMsg('Hãy tích chọn ít nhất 1 nhóm mục tiêu ở danh sách phía trên.', 'warn');
      return;
    }

    const checkTh = document.getElementById('ht-check-th').checked;
    if (checkTh) {
      const safe = [];
      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('public_get_info_doinhom_thuc_hanh', 'id=' + enc(`${g.monhoc}~^~${g.nhom}`));
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`Nhóm ${g.nhom} có tách nhóm thực hành riêng — bỏ qua để tránh thiếu nhóm TH (hãy đổi tay).`, 'warn');
          } else {
            safe.push(g);
          }
        } catch (e) {
          logMsg(`Lỗi kiểm tra thực hành nhóm ${g.nhom}: ${e.message}`, 'err');
          if (e.isSessionLost) { beepAlarm(); return; }
          safe.push(g);
        }
        await sleep(300);
      }
      queue = safe;
      if (!queue.length) {
        logMsg('Không còn nhóm lý thuyết thuần nào để chạy tự động.', 'warn');
        return;
      }
    }

    if (!(await waitUntilScheduled())) return;

    state.round = 0;
    let errCount = 0;
    while (!state.stopFlag && queue.length) {
      state.round++;
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Đổi nhóm — vòng ${state.round} (${queue.length} nhóm)`;

      const nextQueue = [];
      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('doinhom', `idmh=${enc(g.monhoc)}&nhom=${enc(g.nhom)}`);
          errCount = 0;
          const $r = $(xml).find('Result');
          const err = cleanText($r.find('err').text());
          const daxeplichthi = $r.find('daxeplichthi').text().trim();
          const nhombikhoa = $r.find('nhombikhoa').text().trim();
          const khongthuoc = $r.find('khongthuochedaotao').text().trim();
          const thanhcong = $r.find('thanhcong').text().trim();
          const danhapdiem = $r.find('danhapdiem').text().trim();

          if (err) {
            logMsg(`[Nhóm ${g.nhom}] Lỗi: ${err}`, 'err');
            if (/timeout|đăng nhập|login|phiên/i.test(err)) {
              logMsg('Có dấu hiệu hết phiên đăng nhập — tool tự dừng.', 'err');
              beepAlarm();
              return;
            }
            nextQueue.push(g);
          } else if (thanhcong === '1') {
            logMsg(`THÀNH CÔNG! Đã đổi sang nhóm ${g.nhom} (${g.info}). Hãy bấm "Tải lại trang" để cập nhật TKB!`, 'ok');
            document.title = '[XONG!] Đổi nhóm thành công';
            beepSuccess();
            return;
          } else if (danhapdiem === '1') {
            logMsg('Học phần đã nhập điểm — dừng toàn bộ.', 'err');
            beepAlarm();
            return;
          } else if (daxeplichthi === '1') {
            logMsg(`[Nhóm ${g.nhom}] Đã xếp lịch thi — loại khỏi hàng chờ.`, 'err');
          } else if (khongthuoc === '1') {
            logMsg(`[Nhóm ${g.nhom}] Không thuộc hệ đào tạo — loại khỏi hàng chờ.`, 'err');
          } else if (nhombikhoa === '1') {
            logMsg(`[Nhóm ${g.nhom}] Đang bị khóa — sẽ thử lại...`, 'warn');
            nextQueue.push(g);
          } else {
            const reasons = [];
            const trungtkb = Number($r.find('trungtkb').text());
            const siso = $r.find('si_so_cho_phep').text().trim();
            const tienquyet = Number($r.find('tien_quyet').text());
            if (trungtkb >= 1) reasons.push('Trùng TKB');
            if (siso === '0') reasons.push('Hết sĩ số');
            if (tienquyet > 0) reasons.push('Chưa đạt tiên quyết');
            logMsg(`[V${state.round} | Nhóm ${g.nhom}] Thất bại: ${reasons.join(', ') || 'Chưa rõ lý do'}`, 'warn');
            if (tienquyet > 0) {
              logMsg(`[Nhóm ${g.nhom}] Loại vì thiếu môn tiên quyết.`, 'err');
            } else {
              nextQueue.push(g);
            }
          }
        } catch (e) {
          if (e.isSessionLost) {
            logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
            beepAlarm();
            return;
          }
          if (e.isTransient) errCount++;
          logMsg(`[V${state.round} | Nhóm ${g.nhom}] Lỗi mạng: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
          nextQueue.push(g);
        }
        if (!state.stopFlag) await sleep(computeNextDelay(errCount));
      }
      queue = nextQueue;
    }
    if (!queue.length) logMsg('Hàng chờ trống — đã dừng.', 'warn');
  }

  async function runDangKyLoop() {
    const chks = [...document.querySelectorAll('#ht-dk-groups input[type="checkbox"]:checked')];
    const fromChecks = chks.map((c) => state.dkGroups[Number(c.getAttribute('data-idx'))]).filter(Boolean);
    const manualLines = (document.getElementById('ht-dk-manual').value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, info: `ID thủ công: ${id}` }));

    let queue = [...fromChecks, ...manualLines];
    if (!queue.length) {
      logMsg('Hãy tích chọn ít nhất 1 nhóm hoặc dán ID nhóm thủ công (mỗi dòng 1 ID).', 'warn');
      return;
    }

    const checkTh = document.getElementById('ht-check-th').checked;
    if (checkTh) {
      const safe = [];
      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('public_get_info_mon_thuc_hanh', 'id=' + enc(g.id));
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`Nhóm "${g.info}" có thực hành riêng — bỏ qua để tránh đăng ký thiếu nhóm TH.`, 'warn');
          } else {
            safe.push(g);
          }
        } catch (e) {
          logMsg(`Lỗi kiểm tra thực hành "${g.info}": ${e.message}`, 'err');
          if (e.isSessionLost) { beepAlarm(); return; }
          safe.push(g);
        }
        await sleep(300);
      }
      queue = safe;
      if (!queue.length) {
        logMsg('Không còn nhóm lý thuyết thuần nào để đăng ký tự động.', 'warn');
        return;
      }
    }

    if (!(await waitUntilScheduled())) return;

    state.round = 0;
    let errCount = 0;
    while (!state.stopFlag && queue.length) {
      state.round++;
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Đăng ký — vòng ${state.round} (${queue.length} nhóm)`;

      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(g.id));
          errCount = 0;
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`THÀNH CÔNG! Đã đăng ký "${g.info}". Hãy bấm "Tải lại trang" để cập nhật TKB!`, 'ok');
            document.title = '[XONG!] Đăng ký thành công';
            beepSuccess();
            return;
          }
          if (msg === 'ERR_TIMEOUT') {
            logMsg('Hết phiên đăng nhập (ERR_TIMEOUT) — hãy đăng nhập lại rồi chạy tiếp.', 'err');
            beepAlarm();
            return;
          }
          logMsg(`[V${state.round} | ${g.info}] ${safeDecode(msg) || 'Chưa thành công'}`, 'warn');
        } catch (e) {
          if (e.isSessionLost) {
            logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
            beepAlarm();
            return;
          }
          if (e.isTransient) errCount++;
          logMsg(`[V${state.round} | ${g.info}] Lỗi mạng: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
        }
        if (!state.stopFlag) await sleep(computeNextDelay(errCount));
      }
    }
  }

  async function executeSwap(oldCourse, target, rollbackId, allowUnconfirm) {
    if (oldCourse.isConfirmed && allowUnconfirm && oldCourse.unconfirmId) {
      logMsg(`Đang hủy xác nhận HP cũ (${oldCourse.label})...`, 'warn');
      try {
        const { xml } = await ajaxPost('public_xoa_xac_nhan_dangky', 'id=' + enc(oldCourse.unconfirmId));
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
      const delText = await ajaxPostText('xoamonhoc', delPayload, 15000);
      if (isLoginPageHtml(delText) || /ERR_TIMEOUT/i.test(delText)) {
        logMsg('Phát hiện hết phiên khi xóa HP cũ! Hãy tải lại trang kiểm tra ngay!', 'err');
        beepAlarm();
        return { aborted: true };
      }
      logMsg('Đã gửi lệnh xóa HP cũ — đăng ký lớp mới NGAY!', 'warn');
    } catch (e) {
      logMsg(`Lỗi mạng khi xóa HP cũ: ${e.message}. Kiểm tra lại bảng môn học trước khi thử tiếp!`, 'err');
      beepAlarm();
      return { aborted: true };
    }

    let lastErr = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(target.id), 15000);
        const msg = $(xml).find('Result').find('msg').text();
        if (msg === 'OK') {
          logMsg(`THÀNH CÔNG! Đã xóa "${oldCourse.label}" và đăng ký "${target.info}". Hãy F5 kiểm tra và Xác nhận đăng ký!`, 'ok');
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
      if (attempt < 2) await sleep(MIN_DELAY);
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
    if (oldCourse.isConfirmed && !allowUnconfirm) {
      logMsg('Lưu ý: Học phần cũ đang ở trạng thái Đã xác nhận — HPU2 có thể chặn xóa nếu không hủy xác nhận trước.', 'warn');
    }

    if (document.getElementById('ht-check-th').checked) {
      try {
        const { xml } = await ajaxPost('public_get_info_mon_thuc_hanh', 'id=' + enc(target.id));
        if ($(xml).find('Result').find('msg').text() === 'OK') {
          logMsg('Lớp mục tiêu có tách nhóm thực hành riêng — dừng để tránh xóa môn cũ rồi không đăng ký trọn gói được!', 'err');
          return;
        }
      } catch (e) {
        logMsg(`Lỗi kiểm tra thực hành lớp mục tiêu: ${e.message}`, 'err');
        if (e.isSessionLost) { beepAlarm(); return; }
      }
    }

    if (param) {
      try {
        const { xml } = await ajaxPost('public_check_xacnhan', 'id=' + enc(param));
        const $cr = $(xml).find('Result');
        if ($cr.length && $cr.find('msg').text() === 'OK' && Number($cr.find('xacnhan_all').text()) <= 0) {
          logMsg('Cảnh báo: Đang có học phần chưa xác nhận — HPU2 có thể chặn dangkymonhoc!', 'warn');
        }
      } catch (_) {}
    }

    if (!(await waitUntilScheduled())) return;

    const fullRe = parseFullKeywordMatcher(customFull) || /hết\s*sĩ\s*số|hết\s*chỗ|đã\s*đầy|sĩ\s*số|si\s*so|full/i;
    document.getElementById('ht-swap-rollback-box').style.display = 'none';
    state.round = 0;
    let errCount = 0;

    while (!state.stopFlag) {
      state.round++;
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Xóa→ĐK — vòng ${state.round}`;

      let slotFound = false;
      let foundReason = '';

      try {
        if (detectMode === 'probe_dk') {
          const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(target.id));
          errCount = 0;
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`ĐĂNG KÝ THÀNH CÔNG TRỰC TIẾP (chưa cần xóa môn cũ)! "${target.info}". Kiểm tra lại nếu muốn xóa HP cũ bằng tay.`, 'ok');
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
          const { xml } = await ajaxPost('public_get_info', 'id=' + enc(param));
          errCount = 0;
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
              logMsg(`[V${state.round}] Không xác định được trạng thái (${res.reason}) — giữ nguyên HP cũ.`, 'warn');
            }
          }
        }
      } catch (e) {
        if (e.isSessionLost) {
          logMsg('Phát hiện trang đăng nhập — đã hết phiên! Tool tự dừng.', 'err');
          beepAlarm();
          return;
        }
        if (e.isTransient) errCount++;
        logMsg(`[V${state.round}] Lỗi mạng: ${e.message}${errCount ? ' (tự giãn nghỉ)' : ''}`, 'err');
      }

      if (slotFound) {
        beepSuccess();
        document.title = '[CÓ CHỖ!] Lớp mục tiêu đang trống';
        logMsg(`PHÁT HIỆN CÓ CHỖ TRỐNG! ${foundReason}`, 'ok');

        if (actionMode === 'auto') {
          await executeSwap(oldCourse, target, rollbackId, allowUnconfirm);
          return;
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

      if (!state.stopFlag) await sleep(computeNextDelay(errCount));
    }
  }

  async function startTool() {
    if (state.running) return;
    if (state.activeTab === 'tkb') {
      logMsg('Đang ở tab Thời khóa biểu — hãy chuyển sang tab Đổi nhóm / ĐK mới / Xóa → ĐK để chạy.', 'warn');
      return;
    }
    state.stopFlag = false;
    setRunningUI(true, 'Đang khởi động...');
    try {
      if (state.activeTab === 'doi') await runDoiNhomLoop();
      else if (state.activeTab === 'dk') await runDangKyLoop();
      else if (state.activeTab === 'swap') await runSwapLoop();
    } finally {
      hideSwapConfirmBox();
      setRunningUI(false, state.stopFlag ? 'Đã dừng' : 'Sẵn sàng');
    }
  }

  function stopTool() {
    state.stopFlag = true;
    hideSwapConfirmBox();
    logMsg('Đang dừng tool...', 'warn');
  }

  function copyLastHtml() {
    if (!state.lastHtml) {
      logMsg('Chưa có HTML mẫu. Hãy bấm "Tải nhóm", "Tải CTĐT", "Kiểm tra thử" hoặc "TKB" trước.', 'warn');
      return;
    }
    const text = state.lastHtml.slice(0, 6000);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => logMsg(`Đã copy ${text.length} ký tự (${state.lastHtmlLabel || 'mẫu'}) vào clipboard.`, 'ok'))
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
    #hpu2-tool { position: fixed; top: 14px; right: 14px; width: 420px; max-width: calc(100vw - 20px); background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,.45); z-index: 2147483000; font-size: 12.5px; line-height: 1.4; transition: width .15s ease; }
    #hpu2-tool.ht-wide { width: min(92vw, 860px); }
    #hpu2-tool .ht-head { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; background: #1e293b; border-bottom: 1px solid #334155; border-radius: 10px 10px 0 0; cursor: move; user-select: none; }
    #hpu2-tool .ht-title { font-weight: 700; color: #38bdf8; font-size: 13px; }
    #hpu2-tool .ht-head-btns { display: flex; gap: 6px; }
    #hpu2-tool .ht-body { padding: 10px 12px; max-height: calc(100vh - 64px); overflow-y: auto; }
    #hpu2-tool .ht-tabs { display: flex; gap: 4px; margin-bottom: 10px; }
    #hpu2-tool .ht-tab { flex: 1; padding: 6px 4px; border: 1px solid #334155; background: #1e293b; color: #94a3b8; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 11.5px; white-space: nowrap; }
    #hpu2-tool .ht-tab.active { background: #0284c7; color: #fff; border-color: #0284c7; }
    #hpu2-tool .ht-row { display: flex; gap: 6px; margin-bottom: 7px; align-items: center; flex-wrap: nowrap; }
    #hpu2-tool select, #hpu2-tool input[type="text"], #hpu2-tool input[type="number"], #hpu2-tool textarea { width: 100%; background: #1e293b; color: #f8fafc; border: 1px solid #475569; border-radius: 6px; padding: 5px 8px; font-size: 12px; outline: none; margin: 0; }
    #hpu2-tool textarea { resize: vertical; min-height: 44px; font-family: monospace; }
    #hpu2-tool button { background: #334155; color: #f1f5f9; border: 1px solid #475569; border-radius: 6px; padding: 5px 9px; cursor: pointer; font-size: 12px; font-weight: 600; white-space: nowrap; }
    #hpu2-tool button:hover:not(:disabled) { background: #475569; }
    #hpu2-tool button:disabled { opacity: .45; cursor: not-allowed; }
    #hpu2-tool .ht-btn-primary { background: #16a34a; border-color: #16a34a; color: #fff; }
    #hpu2-tool .ht-btn-primary:hover:not(:disabled) { background: #15803d; }
    #hpu2-tool .ht-btn-danger { background: #dc2626; border-color: #dc2626; color: #fff; }
    #hpu2-tool .ht-btn-warn { background: #b45309; border-color: #f59e0b; color: #fff; }
    #hpu2-tool .ht-btn-icon { padding: 2px 7px; font-size: 12px; }
    #hpu2-tool .ht-btn-mini { padding: 2px 6px; font-size: 11px; background: #0369a1; border-color: #0284c7; color: #fff; flex-shrink: 0; }
    #hpu2-tool .ht-btn-mini:hover { background: #0284c7; }
    #hpu2-tool .ht-list { max-height: 150px; overflow-y: auto; background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 6px; margin-bottom: 8px; }
    #hpu2-tool .ht-item { display: flex; gap: 6px; align-items: center; justify-content: space-between; padding: 4px 5px; border-radius: 4px; }
    #hpu2-tool .ht-item:hover { background: #1e293b; }
    #hpu2-tool .ht-item-lbl { display: flex; gap: 6px; align-items: flex-start; cursor: pointer; color: #e2e8f0; margin: 0; font-weight: 400; flex: 1; min-width: 0; }
    #hpu2-tool .ht-item-lbl input { width: auto; margin-top: 2px; flex-shrink: 0; }
    #hpu2-tool .ht-item-lbl span { word-break: break-word; }
    #hpu2-tool .ht-empty { color: #64748b; font-size: 11.5px; text-align: center; padding: 10px 6px; }
    #hpu2-tool .ht-empty-light { color: #475569; }
    #hpu2-tool .ht-lbl { color: #94a3b8; font-size: 11px; margin: 4px 0 3px; display: block; }
    #hpu2-tool .ht-note { background: rgba(245, 158, 11, 0.14); border: 1px solid #b45309; color: #fde68a; border-radius: 6px; padding: 6px 8px; font-size: 11.2px; margin-bottom: 7px; }
    #hpu2-tool .ht-alert-box { background: rgba(22, 163, 74, 0.18); border: 1px solid #22c55e; color: #dcfce7; border-radius: 6px; padding: 7px 8px; font-size: 11.5px; margin-bottom: 8px; }
    #hpu2-tool .ht-rollback-box { background: rgba(220, 38, 38, 0.18); border: 1px solid #ef4444; color: #fee2e2; border-radius: 6px; padding: 7px 8px; font-size: 11.5px; margin-bottom: 8px; }
    #hpu2-tool .ht-preview { background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 6px 8px; font-size: 11px; font-family: Consolas, monospace; margin-bottom: 8px; word-break: break-word; min-height: 30px; }
    #hpu2-tool .ht-cfg { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 7px 8px; margin-bottom: 8px; }
    #hpu2-tool .ht-chk-inline { display: flex; align-items: flex-start; gap: 6px; color: #cbd5e1; font-size: 11.3px; cursor: pointer; margin: 3px 0 0; }
    #hpu2-tool .ht-chk-inline input { width: auto; margin: 2px 0 0; flex-shrink: 0; }
    #hpu2-tool .ht-meta { display: flex; justify-content: space-between; font-size: 11px; color: #94a3b8; margin-bottom: 6px; }
    #hpu2-tool #ht-log { height: 115px; overflow-y: auto; background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 6px; font-family: Consolas, monospace; font-size: 11px; }
    #hpu2-tool .ht-log-line { margin-bottom: 3px; word-break: break-word; }
    #hpu2-tool .ht-mini .ht-body { display: none; }
    #hpu2-tool .ht-subtabs { display: flex; gap: 5px; margin-bottom: 8px; }
    #hpu2-tool .ht-subtab { flex: 1; padding: 4px 6px; font-size: 11.5px; background: #1e293b; color: #94a3b8; border: 1px solid #334155; border-radius: 5px; }
    #hpu2-tool .ht-subtab.active { background: #0f766e; color: #fff; border-color: #14b8a6; }
    #hpu2-tool .ht-tkb-card { border: 1px solid #334155; border-radius: 6px; margin-bottom: 8px; overflow: hidden; background: #1e293b; }
    #hpu2-tool .ht-tkb-card-head { display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; font-size: 11.5px; font-weight: 600; color: #e2e8f0; border-bottom: 1px solid #334155; }
    #hpu2-tool .ht-tkb-box { background: #ffffff; color: #0f172a; padding: 6px; overflow: auto; max-height: 360px; font-size: 11px; }
    #hpu2-tool.ht-tkb-split .ht-tkb-box { max-height: 220px; }
    #hpu2-tool .ht-tkb-box table { border-collapse: collapse; width: 100%; background: #ffffff; color: #0f172a; margin: 0; }
    #hpu2-tool .ht-tkb-box th, #hpu2-tool .ht-tkb-box td { border: 1px solid #cbd5e1; padding: 4px 5px; font-size: 11px; line-height: 1.3; vertical-align: top; }
    #hpu2-tool .ht-tkb-box th { background: #e2e8f0; color: #0f172a; font-weight: 700; text-align: center; }
    #hpu2-tool .ht-tkb-box img { max-width: 100%; height: auto; }
  ` });
  document.head.appendChild(style);

  // --- UI ---
  const panel = el('div', { id: 'hpu2-tool' }, [
    el('div', { class: 'ht-head', id: 'ht-head' }, [
      el('span', { class: 'ht-title', text: 'HPU2 Credit Tool v1.2' }),
      el('div', { class: 'ht-head-btns' }, [
        el('button', {
          id: 'ht-btn-wide',
          class: 'ht-btn-icon',
          text: '⤢',
          title: 'Phóng rộng / Thu nhỏ khung tool',
          onclick: () => setWide(!state.wide, false),
        }),
        el('button', {
          class: 'ht-btn-icon',
          text: '—',
          title: 'Thu gọn / Mở rộng',
          onclick: () => panel.classList.toggle('ht-mini'),
        }),
        el('button', {
          class: 'ht-btn-icon',
          text: '×',
          title: 'Đóng tool',
          onclick: () => { stopTool(); panel.remove(); style.remove(); },
        }),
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
        el('span', { class: 'ht-lbl', text: 'Chọn học phần đang có nút Đổi nhóm:' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-doi-subject' }),
          el('button', { text: 'Quét lại', onclick: scanPageDoiNhom }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Tải danh sách nhóm', onclick: loadDoiNhomGroups, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('span', { class: 'ht-lbl', text: 'Tích chọn 1 hoặc nhiều nhóm dự phòng (nếu có nút TKB thì bấm để xem lịch):' }),
        el('div', { id: 'ht-doi-groups', class: 'ht-list' }, [
          el('div', { class: 'ht-empty', text: 'Bấm "Tải danh sách nhóm" để hiển thị.' }),
        ]),
      ]),

      // Tab Dang ky moi
      el('div', { id: 'ht-pane-dk', style: 'display:none' }, [
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Tải danh sách CTĐT', onclick: loadCtdtList, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-dk-ctdt' }, [el('option', { value: '', text: '-- Bấm tải CTĐT hoặc nhập mã ở dưới --' })]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-dk-code', type: 'text', placeholder: 'Hoặc nhập mã HP (vd: INF208)' }),
          el('button', { text: 'Tải nhóm', onclick: loadDangKyGroups }),
        ]),
        el('span', { class: 'ht-lbl', text: 'Chọn nhóm mục tiêu / dự phòng:' }),
        el('div', { id: 'ht-dk-groups', class: 'ht-list' }, [
          el('div', { class: 'ht-empty', text: 'Bấm "Tải nhóm" để hiển thị.' }),
        ]),
        el('span', { class: 'ht-lbl', text: 'Hoặc dán ID nhóm thủ công (mỗi dòng 1 ID):' }),
        el('div', { class: 'ht-row' }, [el('textarea', { id: 'ht-dk-manual', placeholder: 'Tùy chọn dự phòng khi chưa tải được danh sách nhóm...' })]),
      ]),

      // Tab Xoa -> DK (canh nha cho)
      el('div', { id: 'ht-pane-swap', style: 'display:none' }, [
        el('div', {
          class: 'ht-note',
          text: 'Cùng 1 môn hãy dùng tab "Đổi nhóm" (an toàn tuyệt đối). Tab này chỉ dùng khi khác môn/lớp buộc phải xóa cũ trước khi đăng ký mới.',
        }),
        el('span', { class: 'ht-lbl', text: '1. Học phần cũ sẽ bị xóa khi có chỗ:' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-swap-old' }),
          el('button', { text: 'Quét lại', onclick: scanPageRegisteredCourses }),
        ]),
        el('label', { class: 'ht-chk-inline', style: 'margin-bottom:5px' }, [
          el('input', { id: 'ht-swap-unconfirm', type: 'checkbox', checked: true }),
          el('span', { text: 'Tự hủy xác nhận HP cũ trước khi xóa (nếu môn đó đang [Đã XN])' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-rollback', type: 'text', placeholder: 'ID nhóm cũ để bấm ĐK lại nếu hụt (tùy chọn)' }),
        ]),

        el('span', { class: 'ht-lbl', text: '2. Lớp mong muốn (canh ai nhả chỗ):' }),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-param', type: 'text', placeholder: 'Mã HP mục tiêu (vd: INF208 hoặc id_sv~^~INF208)' }),
          el('button', { text: 'Tải nhóm', onclick: loadSwapTargetGroups }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', {
            id: 'ht-swap-target',
            onchange: (e) => {
              const g = state.swapGroups[Number(e.target.value)];
              if (g && g.matchKey) document.getElementById('ht-swap-target-key').value = g.matchKey;
            },
          }, [el('option', { value: '', text: '-- Bấm "Tải nhóm" hoặc dán ID ở dưới --' })]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-target-key', type: 'text', placeholder: 'Từ khóa dòng nhóm (giữ khớp khi nút ĐK ẩn lúc đầy)', style: 'flex:1' }),
          el('input', { id: 'ht-swap-target-manual', type: 'text', placeholder: 'ID ĐK thủ công', style: 'flex:1' }),
        ]),

        el('span', { class: 'ht-lbl', text: '3. Cách dò chỗ trống & hành động:' }),
        el('div', { class: 'ht-row' }, [
          el('select', { id: 'ht-swap-detect' }, [
            el('option', { value: 'auto', text: 'Đọc sĩ số từ public_get_info (chỉ đọc)' }),
            el('option', { value: 'btn_appear', text: 'Nút chonnhommondangky xuất hiện / hết khóa' }),
            el('option', { value: 'probe_dk', text: 'Dò bằng phản hồi dangkymonhoc (khi không đọc được bảng)' }),
          ]),
        ]),
        el('div', { class: 'ht-row' }, [
          el('input', { id: 'ht-swap-custom-full', type: 'text', placeholder: 'Từ khóa/regex coi là ĐẦY (tùy chọn, vd: 0/50)' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('select', {
            id: 'ht-swap-action',
            onchange: (e) => {
              document.getElementById('ht-swap-risk-wrap').style.display = e.target.value === 'auto' ? 'flex' : 'none';
            },
          }, [
            el('option', { value: 'confirm', text: 'Báo chuông & chờ bấm xác nhận mới xóa (An toàn)' }),
            el('option', { value: 'auto', text: 'Tự động xóa HP cũ → ĐK lớp mới ngay' }),
          ]),
        ]),
        el('label', { id: 'ht-swap-risk-wrap', class: 'ht-chk-inline', style: 'display:none;margin-bottom:6px;color:#fca5a5' }, [
          el('input', { id: 'ht-swap-accept-risk', type: 'checkbox' }),
          el('span', { text: 'Tôi hiểu rủi ro có thể mất cả 2 lớp nếu hết chỗ giữa 2 lệnh xóa & ĐK' }),
        ]),
        el('div', { class: 'ht-row' }, [
          el('button', { text: 'Kiểm tra thử 1 lần', onclick: testSwapCheckOnce, style: 'flex:1' }),
          el('button', { text: 'Copy HTML mẫu', onclick: copyLastHtml }),
        ]),
        el('div', { id: 'ht-swap-preview', class: 'ht-preview', text: 'Chưa kiểm tra sĩ số lớp mục tiêu.' }),

        el('div', { id: 'ht-swap-confirm-box', class: 'ht-alert-box', style: 'display:none' }, [
          el('div', { id: 'ht-swap-confirm-text', style: 'margin-bottom:6px;font-weight:600' }),
          el('div', { class: 'ht-row', style: 'margin-bottom:0' }, [
            el('button', {
              class: 'ht-btn-warn',
              text: 'XÓA CŨ & ĐK NGAY',
              style: 'flex:1',
              onclick: () => { if (state.swapDecisionResolver) state.swapDecisionResolver('exec'); },
            }),
            el('button', {
              text: 'Bỏ qua',
              onclick: () => { if (state.swapDecisionResolver) state.swapDecisionResolver('skip'); },
            }),
          ]),
        ]),
        el('div', { id: 'ht-swap-rollback-box', class: 'ht-rollback-box', style: 'display:none' }, [
          el('div', { id: 'ht-swap-rollback-text', style: 'margin-bottom:6px' }),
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
          el('input', { id: 'ht-tkb-group-id', type: 'text', placeholder: 'Hoặc nhập ID nhóm xem qua get_tkb...' }),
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
            el('button', { class: 'ht-btn-icon', text: '↻', title: 'Quét lại TKB trên trang', onclick: () => scanPageTkb(false) }),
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
              title: 'Xóa xem trước TKB nhóm',
              onclick: () => {
                state.hasGroupTkb = false;
                document.getElementById('ht-tkb-group-title').textContent = 'TKB nhóm (chưa chọn)';
                document.getElementById('ht-tkb-group-body').innerHTML = '';
                document.getElementById('ht-tkb-group-body').appendChild(el('div', {
                  class: 'ht-empty ht-empty-light',
                  text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / ĐK mới, hoặc nhập ID ở ô trên.',
                }));
              },
            }),
          ]),
          el('div', { id: 'ht-tkb-group-body', class: 'ht-tkb-box' }, [
            el('div', { class: 'ht-empty ht-empty-light', text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / ĐK mới, hoặc nhập ID ở ô trên.' }),
          ]),
        ]),
      ]),

      // Cau hinh san slot (an khi o tab TKB)
      el('div', { id: 'ht-sniper-controls' }, [
        el('div', { class: 'ht-cfg' }, [
          el('div', { class: 'ht-row', style: 'margin-bottom:4px' }, [
            el('div', { style: 'flex:1.1' }, [
              el('span', { class: 'ht-lbl', text: 'Nghỉ (ms, ≥800):', style: 'margin-top:0' }),
              el('input', { id: 'ht-delay', type: 'number', value: '1500', min: String(MIN_DELAY), step: '100' }),
            ]),
            el('div', { style: 'flex:0.9' }, [
              el('span', { class: 'ht-lbl', text: 'Jitter (ms):', style: 'margin-top:0' }),
              el('input', { id: 'ht-jitter', type: 'number', value: '300', min: '0', step: '50' }),
            ]),
            el('div', { style: 'flex:1.1' }, [
              el('span', { class: 'ht-lbl', text: 'Hẹn (HH:MM:SS):', style: 'margin-top:0' }),
              el('input', { id: 'ht-time', type: 'text', placeholder: 'Chạy ngay' }),
            ]),
          ]),
          el('label', { class: 'ht-chk-inline' }, [
            el('input', { id: 'ht-check-th', type: 'checkbox', checked: true }),
            el('span', { text: 'Tự kiểm tra & bỏ qua nhóm có tách thực hành riêng' }),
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
        el('span', { id: 'ht-clock-hint', text: 'Lệch giờ server: chưa đo' }),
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

  scanPageDoiNhom();
  scanPageRegisteredCourses();
  scanPageTkb(true);
  logMsg('HPU2 Credit Tool v1.2 sẵn sàng.', 'ok');
})();
