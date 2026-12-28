// ==UserScript==
// @name         HPU2 Credit Tool
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  Ho tro san slot doi nhom, dang ky hoc phan va xem thoi khoa bieu tren cong HPU2
// @match        https://sinhvien.hpu2.edu.vn/sinhvien/dangkyhocphan/dangky*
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

  function ajaxPost(path, dataStr, timeout = 15000) {
    return new Promise((resolve, reject) => {
      $.ajax({
        type: 'POST',
        url: BASE + path,
        data: dataStr,
        dataType: 'xml',
        timeout,
        success: function (xml, _status, jqXHR) {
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
          resolve({ xml, jqXHR });
        },
        error: function (jqXHR, textStatus, errorThrown) {
          if (jqXHR && jqXHR.responseText) {
            setLastHtml(jqXHR.responseText, `error:${path}`);
          }
          const code = jqXHR && jqXHR.status ? ` (${jqXHR.status})` : '';
          reject(new Error(`${textStatus || 'Lỗi mạng'}${code}${errorThrown ? ': ' + errorThrown : ''}`));
        },
      });
    });
  }

  function beepSuccess() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      [660, 880, 1100].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.15, ctx.currentTime + idx * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.16 + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + idx * 0.16);
        osc.stop(ctx.currentTime + idx * 0.16 + 0.26);
      });
    } catch (_) {}
  }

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
    while (logBox.children.length > 200) logBox.removeChild(logBox.firstChild);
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
    // Giữ panel không tràn ra ngoài màn hình sau khi đổi độ rộng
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
      found.set(id, { id, info, tkbId });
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
      // Loại bỏ bảng danh sách đăng ký học phần
      if (/Xóa đăng ký|Xác nhận đăng ký|Đổi nhóm/i.test(text)) score -= 50;
      // Ưu tiên bảng con trong cùng thay vì bảng layout bọc ngoài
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
      logMsg(`Không tìm thấy hàm in TKB hoặc form #frm_InTkb trên trang.`, 'warn');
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
    }
  }

  function resolveDkParam() {
    const manualCode = cleanText(document.getElementById('ht-dk-code').value);
    const idSv = ($('#id_sv').val() || '').trim();
    if (manualCode) {
      if (manualCode.includes('~^~')) return manualCode;
      if (!idSv) return '';
      return `${idSv}~^~${manualCode}`;
    }
    const selVal = document.getElementById('ht-dk-ctdt').value;
    if (selVal !== '') {
      const it = state.dkCtdt[Number(selVal)];
      if (it) {
        if (it.idParam) return it.idParam;
        if (idSv) return `${idSv}~^~${it.ma}`;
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

    const delay = getDelayMs();
    state.round = 0;
    while (!state.stopFlag && queue.length) {
      state.round++;
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Đổi nhóm — vòng ${state.round} (${queue.length} nhóm)`;

      const nextQueue = [];
      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('doinhom', `idmh=${enc(g.monhoc)}&nhom=${enc(g.nhom)}`);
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
          logMsg(`[V${state.round} | Nhóm ${g.nhom}] Lỗi mạng: ${e.message}`, 'err');
          nextQueue.push(g);
        }
        if (!state.stopFlag) await sleep(delay);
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

    const delay = getDelayMs();
    state.round = 0;
    while (!state.stopFlag && queue.length) {
      state.round++;
      const status = document.getElementById('ht-status');
      if (status) status.textContent = `Đăng ký — vòng ${state.round} (${queue.length} nhóm)`;

      for (const g of queue) {
        if (state.stopFlag) return;
        try {
          const { xml } = await ajaxPost('dangkymonhoc', 'id=' + enc(g.id));
          const msg = $(xml).find('Result').find('msg').text();
          if (msg === 'OK') {
            logMsg(`THÀNH CÔNG! Đã đăng ký "${g.info}". Hãy bấm "Tải lại trang" để cập nhật TKB!`, 'ok');
            document.title = '[XONG!] Đăng ký thành công';
            beepSuccess();
            return;
          }
          if (msg === 'ERR_TIMEOUT') {
            logMsg('Hết phiên đăng nhập (ERR_TIMEOUT) — hãy đăng nhập lại rồi chạy tiếp.', 'err');
            return;
          }
          logMsg(`[V${state.round} | ${g.info}] ${safeDecode(msg) || 'Chưa thành công'}`, 'warn');
        } catch (e) {
          logMsg(`[V${state.round} | ${g.info}] Lỗi mạng: ${e.message}`, 'err');
        }
        if (!state.stopFlag) await sleep(delay);
      }
    }
  }

  async function startTool() {
    if (state.running) return;
    if (state.activeTab === 'tkb') {
      logMsg('Đang ở tab Thời khóa biểu — hãy chuyển sang "Đổi nhóm" hoặc "Đăng ký mới" để bắt đầu săn.', 'warn');
      return;
    }
    state.stopFlag = false;
    setRunningUI(true, 'Đang khởi động...');
    try {
      if (state.activeTab === 'doi') await runDoiNhomLoop();
      else await runDangKyLoop();
    } finally {
      setRunningUI(false, state.stopFlag ? 'Đã dừng' : 'Sẵn sàng');
    }
  }

  function stopTool() {
    state.stopFlag = true;
    logMsg('Đang dừng tool...', 'warn');
  }

  function copyLastHtml() {
    if (!state.lastHtml) {
      logMsg('Chưa có HTML mẫu. Hãy bấm "Tải nhóm", "Tải CTĐT" hoặc "TKB" trước.', 'warn');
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
    document.getElementById('ht-tab-doi').classList.toggle('active', tab === 'doi');
    document.getElementById('ht-tab-dk').classList.toggle('active', tab === 'dk');
    document.getElementById('ht-tab-tkb').classList.toggle('active', tab === 'tkb');
    document.getElementById('ht-pane-doi').style.display = tab === 'doi' ? 'block' : 'none';
    document.getElementById('ht-pane-dk').style.display = tab === 'dk' ? 'block' : 'none';
    document.getElementById('ht-pane-tkb').style.display = tab === 'tkb' ? 'block' : 'none';
    document.getElementById('ht-sniper-controls').style.display = tab === 'tkb' ? 'none' : 'block';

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
    #hpu2-tool { position: fixed; top: 14px; right: 14px; width: 410px; max-width: calc(100vw - 20px); background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,.45); z-index: 2147483000; font-size: 12.5px; line-height: 1.4; transition: width .15s ease; }
    #hpu2-tool.ht-wide { width: min(92vw, 860px); }
    #hpu2-tool .ht-head { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; background: #1e293b; border-bottom: 1px solid #334155; border-radius: 10px 10px 0 0; cursor: move; user-select: none; }
    #hpu2-tool .ht-title { font-weight: 700; color: #38bdf8; font-size: 13px; }
    #hpu2-tool .ht-head-btns { display: flex; gap: 6px; }
    #hpu2-tool .ht-body { padding: 10px 12px; max-height: calc(100vh - 64px); overflow-y: auto; }
    #hpu2-tool .ht-tabs { display: flex; gap: 6px; margin-bottom: 10px; }
    #hpu2-tool .ht-tab { flex: 1; padding: 6px 6px; border: 1px solid #334155; background: #1e293b; color: #94a3b8; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12px; }
    #hpu2-tool .ht-tab.active { background: #0284c7; color: #fff; border-color: #0284c7; }
    #hpu2-tool .ht-row { display: flex; gap: 6px; margin-bottom: 7px; align-items: center; flex-wrap: nowrap; }
    #hpu2-tool select, #hpu2-tool input[type="text"], #hpu2-tool input[type="number"], #hpu2-tool textarea { width: 100%; background: #1e293b; color: #f8fafc; border: 1px solid #475569; border-radius: 6px; padding: 5px 8px; font-size: 12px; outline: none; margin: 0; }
    #hpu2-tool textarea { resize: vertical; min-height: 44px; font-family: monospace; }
    #hpu2-tool button { background: #334155; color: #f1f5f9; border: 1px solid #475569; border-radius: 6px; padding: 5px 10px; cursor: pointer; font-size: 12px; font-weight: 600; white-space: nowrap; }
    #hpu2-tool button:hover:not(:disabled) { background: #475569; }
    #hpu2-tool button:disabled { opacity: .45; cursor: not-allowed; }
    #hpu2-tool .ht-btn-primary { background: #16a34a; border-color: #16a34a; color: #fff; }
    #hpu2-tool .ht-btn-primary:hover:not(:disabled) { background: #15803d; }
    #hpu2-tool .ht-btn-danger { background: #dc2626; border-color: #dc2626; color: #fff; }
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
    #hpu2-tool .ht-cfg { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 7px 8px; margin-bottom: 8px; }
    #hpu2-tool .ht-chk-inline { display: flex; align-items: center; gap: 6px; color: #cbd5e1; font-size: 11.5px; cursor: pointer; margin: 2px 0 0; }
    #hpu2-tool .ht-chk-inline input { width: auto; margin: 0; }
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
      el('span', { class: 'ht-title', text: 'HPU2 Credit Tool v1.1' }),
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
        el('button', { id: 'ht-tab-dk', class: 'ht-tab', text: 'Đăng ký mới', onclick: () => switchTab('dk') }),
        el('button', { id: 'ht-tab-tkb', class: 'ht-tab', text: 'Thời khóa biểu', onclick: () => switchTab('tkb') }),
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
                  text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / Đăng ký mới, hoặc nhập ID ở ô trên.',
                }));
              },
            }),
          ]),
          el('div', { id: 'ht-tkb-group-body', class: 'ht-tkb-box' }, [
            el('div', { class: 'ht-empty ht-empty-light', text: 'Bấm nút "TKB" cạnh mỗi nhóm ở tab Đổi nhóm / Đăng ký mới, hoặc nhập ID ở ô trên.' }),
          ]),
        ]),
      ]),

      // Cau hinh san slot (an khi o tab TKB)
      el('div', { id: 'ht-sniper-controls' }, [
        el('div', { class: 'ht-cfg' }, [
          el('div', { class: 'ht-row', style: 'margin-bottom:4px' }, [
            el('div', { style: 'flex:1' }, [
              el('span', { class: 'ht-lbl', text: 'Nghỉ giữa request (ms, ≥800):', style: 'margin-top:0' }),
              el('input', { id: 'ht-delay', type: 'number', value: '1500', min: String(MIN_DELAY), step: '100' }),
            ]),
            el('div', { style: 'flex:1' }, [
              el('span', { class: 'ht-lbl', text: 'Hẹn giờ (HH:MM:SS):', style: 'margin-top:0' }),
              el('input', { id: 'ht-time', type: 'text', placeholder: 'Trống = chạy ngay' }),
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
  scanPageTkb(true);
  logMsg('HPU2 Credit Tool v1.1 sẵn sàng.', 'ok');
})();
