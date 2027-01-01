/* Shared UI helpers: no external dependencies. */
export const LOCAL_TOKEN = document.querySelector('meta[name="local-token"]')?.content || '';

export class ApiError extends Error {
  constructor(message, code = 'ERROR', status = 0, details = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export async function api(path, { method = 'GET', body, form, raw, headers = {} } = {}) {
  const opts = { method, headers: { ...headers, 'X-Local-Token': LOCAL_TOKEN }, credentials: 'same-origin' };
  if (form !== undefined) {
    opts.body = form;
  } else if (raw !== undefined) {
    opts.body = raw;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError('本机程序没有响应，可能已经退出。请重新双击 start.cmd 后刷新页面。', 'NETWORK', 0);
  }
  const text = await res.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 300) }; }
  }
  if (!res.ok) {
    throw new ApiError(data.message || `请求失败（${res.status}）`, data.code || 'HTTP_ERROR', res.status, data.details ?? null);
  }
  return data;
}

export async function apiBlob(path) {
  let res;
  try { res = await fetch(path, { headers: { 'X-Local-Token': LOCAL_TOKEN }, credentials: 'same-origin' }); }
  catch { throw new ApiError('本机程序没有响应，请先重新启动程序。', 'NETWORK', 0); }
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    throw new ApiError(data.message || '下载失败。', data.code || 'DOWNLOAD_FAILED', res.status, data.details ?? null);
  }
  return res.blob();
}

export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function debounce(fn, ms = 250) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function pad2(n) { return String(n).padStart(2, '0'); }
export function formatDateKey(dateKey) {
  if (!dateKey) return '';
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return `${y}年${m}月${d}日`;
}
export function formatMonthKey(monthKey) {
  if (!monthKey) return '';
  const [y, m] = String(monthKey).split('-').map(Number);
  return `${y}年${m}月`;
}
export function formatDateTime(iso, { withSeconds = false } = {}) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}${withSeconds ? `:${pad2(d.getSeconds())}` : ''}`;
}
export function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
export function weightText(tenths) { return (Number(tenths) / 10).toFixed(1); }

export function weightPercent(tenths) {
  const t = Number(tenths);
  return Math.min(100, Math.max(0, ((t - 5) / 95) * 100));
}

const URL_RE = /(https?:\/\/[^\s<>"'，。；、）】]+)/g;
export function linkify(text) {
  const s = String(text ?? '');
  return s.split(URL_RE).map((part, i) => {
    if (i % 2 === 1) {
      const href = /^https?:\/\//i.test(part) ? part : '#';
      return `<a href="${esc(href)}" class="inline-link" target="_blank" rel="noopener noreferrer">${esc(part)}</a>`;
    }
    return esc(part);
  }).join('');
}

export function renderMarkdown(text) {
  const lines = esc(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let inList = false;
  let paragraph = [];

  const inline = (s) => s
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html += `<p>${inline(paragraph.join('<br>'))}</p>`;
    paragraph = [];
  };
  const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) { closeList(); flushParagraph(); continue; }
    let m;
    if ((m = /^#{1,4}\s+(.*)$/.exec(line))) {
      closeList(); flushParagraph();
      html += `<h4>${inline(m[1])}</h4>`;
    } else if ((m = /^[-*]\s+(.*)$/.exec(line))) {
      flushParagraph();
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${inline(m[1])}</li>`;
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  closeList(); flushParagraph();
  return html || '<p class="muted">（没有内容）</p>';
}

const ICON_PATHS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  today: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 2.5 2.5L16 9"/>',
  book: '<path d="M5 5.5A2.5 2.5 0 0 1 7.5 3H19v16H7.5A2.5 2.5 0 0 0 5 21.5z"/><path d="M5 5.5v16"/><path d="M9 7h6"/>',
  more: '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  settings: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.4"/><circle cx="8" cy="17" r="2.4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".9" fill="currentColor" stroke="none"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronLeft: '<path d="m14 6-6 6 6 6"/>',
  chevronRight: '<path d="m10 6 6 6-6 6"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
  edit: '<path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17z"/><path d="M13.5 6.5l4 4"/>',
  notebook: '<path d="M6.5 3.5H18a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H6.5A2.5 2.5 0 0 1 4 18V6a2.5 2.5 0 0 1 2.5-2.5z"/><path d="M4 17.5A2.5 2.5 0 0 1 6.5 15H19.5"/><path d="M9 8h6M9 11.5h5"/>',
  listView: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.1" fill="currentColor" stroke="none"/>',
  gridView: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  sparkles: '<path d="m12 3 1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7z"/><path d="m19 15 .7 1.8 1.8.7-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7z"/>',
  check: '<path d="m5 12 4.5 4.5L19 7"/>',
  checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.7 2.7L16.5 9"/>',
  alertTriangle: '<path d="M12 4 3.2 19a1.2 1.2 0 0 0 1 1.8h15.6a1.2 1.2 0 0 0 1-1.8z"/><path d="M12 9v4"/><circle cx="12" cy="16.5" r=".9" fill="currentColor" stroke="none"/>',
  xCircle: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.6-4L4 9"/><path d="M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.6 4L20 15"/><path d="M20 19v-4h-4"/>',
  download: '<path d="M12 4v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/>',
  box: '<path d="M3 8.5 12 4l9 4.5v8L12 21l-9-4.5z"/><path d="m3 8.5 9 4.5 9-4.5"/><path d="M12 13v8"/>',
  shield: '<path d="M12 3 4.5 6v6c0 4.5 3.2 7.7 7.5 9 4.3-1.3 7.5-4.5 7.5-9V6z"/><path d="m8.5 12 2.4 2.4 4.5-4.8"/>',
  chart: '<path d="M4 19V5"/><path d="M4 19h16"/><path d="m7 15 3-4 3 2 4-6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M7 3v4M17 3v4M3 10h18"/>',
  trendUp: '<path d="M4 16 10 10l4 3 6-7"/><path d="M14 6h6v6"/>',
  trendDown: '<path d="M4 8 10 14l4-3 6 7"/><path d="M14 18h6v-6"/>',
  minus: '<path d="M5 12h14"/>',
  eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>',
  eyeOff: '<path d="m3 3 18 18"/><path d="M10.6 6.2A11 11 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.6 3.3M6.2 6.7C3.8 8.5 2.5 12 2.5 12s3.5 6 9.5 6a10.5 10.5 0 0 0 4-.8"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  logout: '<path d="M10 5H5v14h5"/><path d="m14 8 4 4-4 4"/><path d="M18 12H9"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.07 0l2-2A5 5 0 0 0 12 4l-1.2 1.2"/><path d="M14 11a5 5 0 0 0-7.07 0l-2 2A5 5 0 0 0 12 20l1.2-1.2"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4.5 4.5"/>',
  save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h8V3"/><path d="M8 21v-7h8v7"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  fileText: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/>',
  moreHorizontal: '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  collapse: '<path d="m6 9 6 6 6-6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 1 1 4.2 2.1c-.9.7-1.7 1.2-1.7 2.4"/><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none"/>',
};

export function icon(name, size = 18, className = '') {
  return `<svg class="icon ${className}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
}

export function weightBar(tenths, { showValue = true, className = '' } = {}) {
  const p = weightPercent(tenths).toFixed(2);
  return `<span class="weight-bar ${className}" title="权重 ${weightText(tenths)}：题目掌握程度越差，权重越高，抽到概率越大。">` +
    `<span class="weight-track" aria-hidden="true"><span class="weight-marker" style="--p:${p}%"></span></span>` +
    `${showValue ? `<span class="weight-value">${weightText(tenths)}</span>` : ''}</span>`;
}

export function weightSliderHtml(id, tenths, { ariaLabel = '权重滑条', disabled = false } = {}) {
  const value = (Number(tenths) / 10).toFixed(1);
  const p = weightPercent(tenths).toFixed(2);
  return `<div class="weight-slider-wrap" style="--p:${p}%">
    <div class="weight-slider-values" aria-hidden="true"><span class="weight-slider-value" data-weight-slider-value>${weightText(tenths)}</span></div>
    <input id="${esc(id)}" class="weight-range" type="range" min="0.5" max="10" step="0.1" value="${value}" aria-label="${esc(ariaLabel)}" data-weight-range${disabled ? ' disabled' : ''}>
  </div>`;
}

export function setWeightSliderValue(input, tenths) {
  if (!input) return;
  const wrap = input.closest?.('.weight-slider-wrap');
  if (!wrap) return;
  const value = (Number(tenths) / 10).toFixed(1);
  wrap.style.setProperty('--p', `${weightPercent(tenths).toFixed(2)}%`);
  const valueEl = wrap.querySelector('[data-weight-slider-value]');
  if (valueEl) valueEl.textContent = weightText(tenths);
  if (input.value !== value) input.value = value;
}

export function weightHintHtml() {
  return `<div class="weight-help"><div class="weight-endlabels"><span>熟练掌握</span><span>未掌握</span></div><p class="hint">题目掌握程度越差，权重越高，抽到概率越大。</p></div>`;
}

export function stateOptionsHtml({ name, selected = null, idPrefix = 'state', compact = false } = {}) {
  const states = [
    { key: 'easy', label: '很顺', mult: '×0.85', desc: '不看提示，独立顺利做对' },
    { key: 'ok', label: '基本会', mult: '×0.95', desc: '没看提示自己做出来，但有点慢或不太确定' },
    { key: 'hint', label: '需要提示', mult: '×1.10', desc: '自己卡住，看了提示或解析后才明白/做出来' },
    { key: 'lost', label: '完全不会', mult: '×1.25', desc: '没思路，或者看了提示也不懂' },
  ];
  return `<div class="state-options ${compact ? 'compact' : ''}" role="radiogroup" aria-label="这道题做得怎么样">` +
    states.map((s) => {
      const id = `${idPrefix}-${s.key}`;
      return `<label class="state-option" for="${esc(id)}"><input id="${esc(id)}" type="radio" name="${esc(name)}" value="${s.key}" ${selected === s.key ? 'checked' : ''}>` +
        `<span class="state-option-head"><span class="state-label">${esc(s.label)}</span><span class="state-mult">${esc(s.mult)}</span></span>` +
        `${compact ? '' : `<span class="state-desc">${esc(s.desc)}</span>`}</label>`;
    }).join('') + '</div>';
}

/* Toasts */
const toastRoot = () => document.getElementById('toast-root');
export function toast(message, type = 'info', duration = 3600) {
  const root = toastRoot();
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const iconName = type === 'success' ? 'checkCircle' : type === 'error' ? 'xCircle' : type === 'warn' ? 'alertTriangle' : 'info';
  el.innerHTML = `${icon(iconName, 18)}<div class="toast-text"></div>`;
  el.querySelector('.toast-text').textContent = String(message);
  // Keep rapid feedback submissions from burying the page in notifications.
  while (root.children.length >= 4) { try { root.firstElementChild.remove(); } catch { break; } }
  root.appendChild(el);
  const remove = () => { el.classList.add('toast-leave'); setTimeout(() => el.remove(), 240); };
  const timer = setTimeout(remove, duration);
  el.addEventListener('click', () => { clearTimeout(timer); remove(); });
}

/* Busy overlay */
let busyDepth = 0;
export function busyStart(text = '请稍候……') {
  busyDepth += 1;
  const root = document.getElementById('busy-root');
  if (!root) return;
  root.hidden = false;
  root.innerHTML = `<div class="busy-card"><div class="spinner" aria-hidden="true"></div><div class="busy-text"></div></div>`;
  root.querySelector('.busy-text').textContent = text;
}
export function busyEnd() {
  busyDepth = Math.max(0, busyDepth - 1);
  if (busyDepth === 0) {
    const root = document.getElementById('busy-root');
    if (root) { root.hidden = true; root.innerHTML = ''; }
  }
}
export async function withBusy(text, fn) {
  busyStart(text);
  try { return await fn(); } finally { busyEnd(); }
}

/* Modal stack */
const modalStack = [];

export function openModal({
  title = '', body = '', footer = null, size = 'md', dismissible = true, onClose = null,
  initialFocus = null, className = '',
} = {}) {
  const root = document.getElementById('modal-root');
  const layer = document.createElement('div');
  layer.className = 'modal-layer';
  const titleId = `modal-title-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  layer.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop></div>
    <div class="modal-dialog modal-${size} ${className}" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
      <div class="modal-head">
        <h2 id="${titleId}" class="modal-title"></h2>
        ${dismissible ? `<button class="icon-btn modal-close" type="button" data-modal-close aria-label="关闭">${icon('close', 18)}</button>` : ''}
      </div>
      <div class="modal-body"></div>
      ${footer !== null ? '<div class="modal-foot"></div>' : ''}
    </div>`;
  layer.querySelector('.modal-title').textContent = title;
  const bodyEl = layer.querySelector('.modal-body');
  if (body instanceof Node) bodyEl.appendChild(body); else bodyEl.innerHTML = body;
  const footEl = layer.querySelector('.modal-foot');
  if (footEl && footer !== null) {
    if (footEl && typeof footer === 'string') footEl.innerHTML = footer;
  }
  root.appendChild(layer);
  const previousFocus = document.activeElement;
  let closed = false;
  let resolveClose;
  const closedPromise = new Promise((resolve) => { resolveClose = resolve; });

  function onKeydown(e) {
    if (modalStack[modalStack.length - 1]?.layer !== layer) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (dismissible) close('escape');
      return;
    }
    if (e.key === 'Tab') {
      const focusables = [...layer.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && !el.hidden && el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  function close(reason = 'close') {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    layer.remove();
    const idx = modalStack.findIndex((m) => m.layer === layer);
    if (idx >= 0) modalStack.splice(idx, 1);
    try { if (onClose) onClose(reason); } catch { /* ignore */ }
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus(); } catch { /* ignore */ }
    }
    resolveClose(reason);
  }

  layer.querySelector('[data-modal-close]')?.addEventListener('click', () => close('close'));
  layer.querySelector('[data-modal-backdrop]')?.addEventListener('click', () => { if (dismissible) close('backdrop'); });
  document.addEventListener('keydown', onKeydown, true);
  modalStack.push({ layer, close });
  setTimeout(() => {
    const target = (initialFocus && layer.querySelector(initialFocus))
      || layer.querySelector('[autofocus]')
      || layer.querySelector('input:not([type="hidden"]), textarea, button:not([disabled]), [href]');
    if (target) { try { target.focus(); } catch { /* ignore */ } }
  }, 0);

  return {
    layer, dialog: layer.querySelector('.modal-dialog'), bodyEl, footEl, close, closedPromise,
    setTitle(t) { layer.querySelector('.modal-title').textContent = t; },
    setBody(text) { bodyEl.innerHTML = text; },
    isClosed() { return closed; },
  };
}

export function openConfirm({
  title = '请确认', message = '', detail = '', confirmLabel = '确定', cancelLabel = '取消',
  danger = false, initialFocus = '.btn-ghost',
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      modal.close();
    };
    const modal = openModal({
      title,
      size: 'sm',
      dismissible: true,
      onClose: () => { if (!settled) { settled = true; resolve(false); } },
      body: `<div class="confirm-body"><div class="confirm-icon ${danger ? 'danger' : ''}">${icon(danger ? 'alertTriangle' : 'help', 22)}</div><div><p class="confirm-message">${esc(message)}</p>${detail ? `<p class="confirm-detail">${esc(detail)}</p>` : ''}</div></div>`,
      footer: `<button class="btn btn-ghost" type="button" data-cancel>${esc(cancelLabel)}</button><button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" type="button" data-ok>${esc(confirmLabel)}</button>`,
      initialFocus,
    });
    modal.footEl.querySelector('[data-cancel]').addEventListener('click', () => finish(false));
    modal.footEl.querySelector('[data-ok]').addEventListener('click', () => finish(true));
  });
}

export function openCostDialog({ kind = 'feedback', spentCny = 0, limitCny = 0, month = '', allowSkip = true } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      modal.close();
    };
    const skipLabels = {
      feedback: '本次不调用 AI，按四档基础乘数更新',
      suggestion: '暂不调用 AI，改用手动滑条',
      report: '只生成本地统计报告，不调用 AI',
    };
    const skipLabel = skipLabels[kind] || '本次不调用 AI';
    const modal = openModal({
      title: '本月 AI 费用提醒',
      size: 'sm',
      dismissible: true,
      onClose: () => { if (!settled) { settled = true; resolve('cancel'); } },
      body: `<div class="confirm-body"><div class="confirm-icon warn">${icon('alertTriangle', 22)}</div><div>
        <p class="confirm-message">本月 AI 估算费用已达到提醒线。</p>
        <p class="confirm-detail">提醒线 ¥${Number(limitCny).toFixed(2)}，当前约 ¥${Number(spentCny).toFixed(2)}（${esc(month)} 估算）。继续调用 AI 会多花钱；这不是硬性停止，最终金额以服务商账单为准。</p>
        <div class="cost-options">
          <button class="btn btn-primary" type="button" data-choice="confirm">继续调用 AI</button>
          ${allowSkip ? `<button class="btn btn-ghost" type="button" data-choice="skip">${esc(skipLabel)}</button>` : ''}
          <button class="btn btn-ghost" type="button" data-choice="cancel">取消</button>
        </div>
      </div></div>`,
      initialFocus: '[data-choice="cancel"]',
    });
    modal.bodyEl.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => finish(b.dataset.choice)));
    modal.bodyEl.querySelector('[data-choice="confirm"]')?.focus();
  });
}

/* Custom dropdown menu (positioned popover; no native select). */
let activeDropdown = null;
let activeDropdownController = null;
export function closeDropdown() {
  // Abort removes the document/window listeners installed by this menu.
  // Otherwise a listener from an earlier menu can close a newly opened menu
  // on mousedown, before its option receives the click event.
  if (activeDropdownController) {
    activeDropdownController.abort();
    activeDropdownController = null;
  }
  if (activeDropdown) { activeDropdown.remove(); activeDropdown = null; }
}
export function openDropdown(anchor, options, onSelect) {
  closeDropdown();
  const controller = new AbortController();
  const menu = document.createElement('div');
  menu.className = 'dropdown-menu';
  menu.setAttribute('role', 'listbox');
  menu.innerHTML = options.map((opt) => `<button type="button" class="dropdown-item ${opt.selected ? 'selected' : ''}" role="option" aria-selected="${opt.selected ? 'true' : 'false'}" data-value="${esc(opt.value)}" style="--depth:${Number(opt.depth) || 0}">${opt.selected ? icon('check', 15) : '<span class="dropdown-check-space"></span>'}<span>${esc(opt.label)}</span></button>`).join('');
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const width = Math.max(rect.width, 250);
  menu.style.minWidth = `${width}px`;
  menu.style.maxWidth = `min(420px, calc(100vw - 24px))`;
  menu.style.left = `${Math.min(rect.left, window.innerWidth - width - 12)}px`;
  menu.style.maxHeight = `${Math.min(360, Math.max(160, window.innerHeight - rect.bottom - 20))}px`;
  const after = rect.bottom + 6;
  menu.style.top = `${after}px`;
  if (after + 360 > window.innerHeight && rect.top > 380) {
    menu.style.top = `${Math.max(12, rect.top - Math.min(360, rect.top - 12) - 6)}px`;
    menu.style.maxHeight = `${Math.min(360, rect.top - 20)}px`;
  }
  const closeOnDown = (e) => { if (!menu.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) closeDropdown(); };
  const closeOnKey = (e) => { if (e.key === 'Escape') { closeDropdown(); anchor.focus(); } };
  setTimeout(() => {
    if (controller.signal.aborted) return;
    document.addEventListener('mousedown', closeOnDown, { capture: true, signal: controller.signal });
    document.addEventListener('keydown', closeOnKey, { capture: true, signal: controller.signal });
    window.addEventListener('resize', closeDropdown, { once: true, signal: controller.signal });
  }, 0);
  menu.querySelectorAll('[data-value]').forEach((btn) => btn.addEventListener('click', () => {
    const value = btn.dataset.value;
    closeDropdown();
    onSelect(value, options.find((o) => o.value === value));
  }));
  activeDropdownController = controller;
  activeDropdown = menu;
  return menu;
}

/* Image lightbox */
export function openLightbox(images, startIndex = 0, { label = '题目图片预览' } = {}) {
  if (!images || !images.length) return;
  let index = Math.max(0, Math.min(images.length - 1, startIndex));
  let mode = 'fit';
  const layer = document.createElement('div');
  layer.className = 'lightbox-layer';
  layer.innerHTML = `
    <div class="lightbox-backdrop" data-lightbox-backdrop></div>
    <div class="lightbox-top">
      <span class="lightbox-count"></span>
      <div class="lightbox-tools">
        <button class="btn btn-ghost btn-sm" type="button" data-lightbox-mode>原尺寸</button>
        <a class="btn btn-ghost btn-sm" data-lightbox-original target="_blank" rel="noopener noreferrer">${icon('external', 15)}新标签打开</a>
        <button class="icon-btn lightbox-close" type="button" data-lightbox-close aria-label="关闭预览">${icon('close', 20)}</button>
      </div>
    </div>
    <div class="lightbox-stage" data-lightbox-stage>
      <button class="lightbox-nav prev" type="button" data-lightbox-prev aria-label="上一张">${icon('chevronLeft', 28)}</button>
      <img class="lightbox-img" alt="${esc(label)}" draggable="false">
      <button class="lightbox-nav next" type="button" data-lightbox-next aria-label="下一张">${icon('chevronRight', 28)}</button>
    </div>`;
  document.body.appendChild(layer);
  const body = document.body;
  body.classList.add('lightbox-open');
  const img = layer.querySelector('.lightbox-img');
  const stage = layer.querySelector('[data-lightbox-stage]');
  const count = layer.querySelector('.lightbox-count');
  const modeBtn = layer.querySelector('[data-lightbox-mode]');
  const originalLink = layer.querySelector('[data-lightbox-original]');
  const prevBtn = layer.querySelector('[data-lightbox-prev]');
  const nextBtn = layer.querySelector('[data-lightbox-next]');

  function render() {
    const item = images[index];
    img.src = item.url;
    img.alt = `${label} ${index + 1}`;
    count.textContent = `${index + 1} / ${images.length}`;
    originalLink.href = item.url;
    modeBtn.textContent = mode === 'fit' ? '原尺寸' : '适应屏幕';
    stage.classList.toggle('original', mode === 'original');
    prevBtn.hidden = images.length < 2;
    nextBtn.hidden = images.length < 2;
  }
  function close() {
    document.removeEventListener('keydown', onKeydown, true);
    layer.remove();
    body.classList.remove('lightbox-open');
  }
  function onKeydown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    } else if (e.key === 'ArrowLeft' && images.length > 1) {
      e.preventDefault();
      e.stopImmediatePropagation();
      index = (index - 1 + images.length) % images.length;
      render();
    } else if (e.key === 'ArrowRight' && images.length > 1) {
      e.preventDefault();
      e.stopImmediatePropagation();
      index = (index + 1) % images.length;
      render();
    }
  }
  layer.querySelector('[data-lightbox-backdrop]').addEventListener('click', close);
  layer.querySelector('[data-lightbox-close]').addEventListener('click', close);
  stage.addEventListener('click', (e) => { if (e.target === stage) close(); });
  prevBtn.addEventListener('click', (e) => { e.stopPropagation(); index = (index - 1 + images.length) % images.length; render(); });
  nextBtn.addEventListener('click', (e) => { e.stopPropagation(); index = (index + 1) % images.length; render(); });
  modeBtn.addEventListener('click', (e) => { e.stopPropagation(); mode = mode === 'fit' ? 'original' : 'fit'; render(); });
  img.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('keydown', onKeydown, true);
  render();
}

export function closeAllModals() {
  for (const m of [...modalStack].reverse()) { try { m.close('force'); } catch { /* ignore */ } }
}
