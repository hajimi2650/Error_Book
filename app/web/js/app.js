import {
  api, apiBlob, downloadBlob, esc, icon, toast, openModal, openConfirm, openCostDialog,
  withBusy, busyStart, busyEnd, weightBar, weightSliderHtml, setWeightSliderValue, weightHintHtml, weightText,
  stateOptionsHtml, linkify, renderMarkdown, formatDateKey, formatMonthKey, formatDateTime,
  formatTime, formatBytes, debounce, openDropdown, closeDropdown, openLightbox,
} from './core.js';
import {
  createNotePanel, createNoteComposer, buildNoteFormData, noteDraftHasContent,
} from './notes.js';

const mainEl = document.getElementById('main');
const sidebarEl = document.getElementById('sidebar');
let todayNotePanel = null;
let bankNoteDrawer = null;
let uploadNoteComposer = null;
let lastRenderedHash = '#/today';

const state = {
  boot: null,
  settings: null,
  subjects: [],
  subjectId: null,
  view: 'today',
  activeSeq: 0,
  today: null,
  todayLoadSeq: 0,
  bank: null,
  upload: null,
  uploadDraft: null,
  more: { lastExport: null, health: null, reports: [], backups: [], recycle: null, loading: false },
  settingsUi: { keyEditing: false, showKey: false },
};

function currentSubject() {
  return state.subjects.find((s) => s.id === state.subjectId) || null;
}

function localDateKeyNow(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function countdownStatus(countdown, todayKey = localDateKeyNow()) {
  if (!countdown?.date) return null;
  const [y, m, d] = String(countdown.date).split('-').map(Number);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const targetMs = Date.UTC(y, m - 1, d);
  const todayMs = Date.UTC(ty, tm - 1, td);
  if (!Number.isFinite(targetMs) || !Number.isFinite(todayMs)) return null;
  const days = Math.round((targetMs - todayMs) / 86400000);
  if (days < 0) return { state: 'ended', days: 0 };
  if (days === 0) return { state: 'today', days: 0 };
  return { state: 'active', days };
}

function countdownStatusText(status) {
  if (!status) return '';
  if (status.state === 'ended') return '已结束';
  if (status.state === 'today') return '今天';
  return `还有 ${status.days} 天`;
}

function countdownCardHtml() {
  const countdown = state.settings?.countdown;
  const status = countdownStatus(countdown);
  if (!countdown || !status) return '';
  const main = status.state === 'active'
    ? `<span class="countdown-prefix">还有</span><span class="countdown-days">${status.days}</span><span class="countdown-unit">天</span>`
    : `<span class="countdown-days countdown-state">${countdownStatusText(status)}</span>`;
  const summary = `距${countdown.name}：${countdownStatusText(status)} · ${formatDateKey(countdown.date)}`;
  return `<button class="countdown-card" type="button" data-action="edit-countdown" title="${esc(`${summary}。点击修改`)}">
    <span class="countdown-head">${icon('calendar', 15)}<span class="countdown-name">距${esc(countdown.name)}</span></span>
    <span class="countdown-main">${main}</span>
    <span class="countdown-date">${formatDateKey(countdown.date)}</span>
  </button>`;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function messageOf(err) {
  return err?.message || '操作没有成功，请稍后重试。';
}

function noteViewPref() {
  return state.settings?.note_image_view === 'grid' ? 'grid' : 'list';
}

function bankSortPref() {
  return state.settings?.question_sort === 'recent_upload' ? 'recent_upload' : 'recent_done';
}

async function saveUiPreference(patch) {
  state.settings = { ...(state.settings || {}), ...patch };
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: patch });
    if (res?.settings) state.settings = res.settings;
  } catch (err) {
    errToast(err);
  }
}

function errToast(err) {
  toast(messageOf(err), err?.code === 'COST_LIMIT' ? 'info' : 'error', 4800);
}

function routeInfo() {
  const raw = location.hash.replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean);
  const name = parts[0] || 'today';
  if (name === 'report' && parts[1]) return { name: 'report', month: parts[1] };
  if (['today', 'upload', 'bank', 'more', 'settings', 'report'].includes(name)) return { name };
  return { name: 'today' };
}

async function navigate(hash) {
  if (!(await guardOpenNotePanelsForLeave())) return;
  if (location.hash === hash) renderRoute();
  else location.hash = hash;
}

function resetUploadDraft() {
  if (uploadNoteComposer) {
    try { uploadNoteComposer.destroy(); } catch { /* ignore */ }
    uploadNoteComposer = null;
  }
  if (state.uploadDraft?.images) {
    for (const img of state.uploadDraft.images) {
      try { URL.revokeObjectURL(img.url); } catch { /* ignore */ }
    }
  }
  const noteImages = state.uploadDraft?.note?.images || [];
  for (const img of noteImages) {
    if (img?.kind === 'new' && img.url) {
      try { URL.revokeObjectURL(img.url); } catch { /* ignore */ }
    }
  }
  state.uploadDraft = null;
}

function ensureSubjectSelection() {
  if (!state.subjects.length) { state.subjectId = null; return; }
  if (!state.subjects.some((s) => s.id === state.subjectId)) {
    const candidate = state.boot?.lastSubjectId;
    state.subjectId = state.subjects.some((s) => s.id === candidate) ? candidate : state.subjects[0].id;
  }
}

function renderSidebar() {
  const active = state.view === 'report' ? 'more' : state.view;
  const subjects = state.subjects.map((s) => {
    const prog = s.todayDone > 0 ? `${s.todayDone}/${s.dailyTarget}` : '';
    return `<button class="subject-item ${s.id === state.subjectId ? 'active' : ''}" type="button" data-subject-id="${esc(s.id)}" title="${esc(s.name)} · 今日 ${s.todayDone}/${s.dailyTarget}">
      ${icon('folder', 17)}<span class="subject-name">${esc(s.name)}</span>${prog ? `<span class="subject-progress">${esc(prog)}</span>` : ''}
    </button>`;
  }).join('');
  const nav = (view, iconName, label) => `<button class="nav-item ${active === view ? 'active' : ''}" type="button" data-href="#/${view}">
    ${icon(iconName, 18)}<span>${label}</span></button>`;
  sidebarEl.innerHTML = `
    <div class="sidebar-brand">
      <div class="brand-mark">${icon('today', 19)}</div>
      <div class="brand-text"><div class="brand-title">错题系统</div><div class="brand-sub">多科目 · 本地</div></div>
    </div>
    <button class="upload-cta" type="button" data-href="#/upload">${icon('plus', 18)}<span>上传错题</span></button>
    <nav class="nav-group" aria-label="主要功能">
      ${nav('today', 'today', '今日做题')}
      ${nav('bank', 'book', '错题库')}
      ${nav('more', 'more', '更多')}
    </nav>
    <div class="subject-section">
      <div class="subject-head"><span class="section-label">科目</span><button class="add-subject-btn" type="button" data-action="new-subject" title="新建科目" aria-label="新建科目">${icon('plus', 16)}</button></div>
      <div class="subject-list">${subjects || '<div class="subject-empty-note">还没有科目</div>'}</div>
    </div>
    <div class="sidebar-spacer"></div>
    ${countdownCardHtml()}
    <div class="sidebar-bottom">
      ${nav('settings', 'settings', '设置')}
      <div class="version-line">v${esc(state.boot?.app?.version || '0.4.1')} · 数据只在本机</div>
    </div>`;
}

async function refreshBootstrap({ silent = true } = {}) {
  try {
    const data = await api('/api/bootstrap');
    state.boot = data;
    state.settings = data.settings;
    state.subjects = data.subjects;
    const beforeTheme = document.documentElement.dataset.theme;
    applyTheme(data.settings.theme);
    ensureSubjectSelection();
    renderSidebar();
    if (!silent && beforeTheme !== data.settings.theme) { /* theme change is visible immediately */ }
    return data;
  } catch (err) {
    if (!silent) errToast(err);
    return null;
  }
}

async function switchSubject(id) {
  if (!state.subjects.some((s) => s.id === id)) return;
  if (!(await guardOpenNotePanelsForLeave())) return;
  if (state.subjectId !== id) {
    state.subjectId = id;
    state.today = null;
    state.bank = null;
    state.bank = null;
    resetUploadDraft();
    state.more = { ...state.more, reports: [], backups: [], recycle: null };
  }
  state.boot.lastSubjectId = id;
  renderSidebar();
  api('/api/settings', { method: 'PATCH', body: { last_subject_id: id } }).catch(() => {});
  void navigate('#/today');
}

sidebarEl.addEventListener('click', (event) => {
  const subjectBtn = event.target.closest('[data-subject-id]');
  if (subjectBtn) { switchSubject(subjectBtn.dataset.subjectId); return; }
  const hrefBtn = event.target.closest('[data-href]');
  if (hrefBtn) { navigate(hrefBtn.dataset.href); return; }
  const countdownBtn = event.target.closest('[data-action="edit-countdown"]');
  if (countdownBtn) { openCountdownModal(); return; }
  const actionBtn = event.target.closest('[data-action="new-subject"]');
  if (actionBtn) { openNewSubjectModal(); }
});

function setMainView(view) {
  mainEl.className = `main ${view === 'today' ? 'view-today' : 'view-page'}`;
}

function renderRoute() {
  if (!state.boot) return;
  state.activeSeq += 1;
  const seq = state.activeSeq;
  const route = routeInfo();
  state.view = route.name;
  setMainView(route.name === 'today' ? 'today' : 'page');
  mainEl.scrollTop = 0;
  ensureSubjectSelection();
  renderSidebar();
  try { closeDropdown(); } catch { /* ignore */ }
  if (route.name === 'today') { void renderToday(seq); return; }
  if (route.name === 'upload') { void renderUpload(seq); return; }
  if (route.name === 'bank') { void renderBank(seq); return; }
  if (route.name === 'more') { void renderMore(seq); return; }
  if (route.name === 'settings') { void renderSettings(seq); return; }
  if (route.name === 'report') { void renderReport(route.month, seq); return; }
  void renderToday(seq);
}

function welcomeBottom() {
  return `
    <div class="today-center-actions">
      <button class="btn btn-primary" type="button" data-new-subject>${icon('plus', 17)}新建科目</button>
      <button class="btn btn-ghost" type="button" data-href="#/settings">查看设置</button>
    </div>`;
}

function noSubjectPage(iconName = 'book', title = '还没有科目', text = '先新建一个科目：填名称，再导入你自己写的 Markdown 知识点树。') {
  return `<div class="page"><div class="card"><div class="empty-state">
    <div class="empty-icon">${icon(iconName, 25)}</div>
    <div class="empty-title">${esc(title)}</div>
    <p class="empty-text">${esc(text)}</p>
    <div class="empty-actions"><button class="btn btn-primary" type="button" data-new-subject>${icon('plus', 16)}新建科目</button></div>
  </div></div></div>`;
}

function bindNoSubject(root) {
  root.querySelectorAll('[data-new-subject]').forEach((b) => b.addEventListener('click', openNewSubjectModal));
  root.querySelectorAll('[data-href]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.href)));
}

/* ---------- tree preview & picker ---------- */
function treePreviewHtml(nodes) {
  const roots = [];
  const stack = [];
  for (const n of nodes) {
    const node = { ...n, children: [] };
    if (n.depth === 0) roots.push(node);
    else (stack[n.depth - 1]?.children || roots).push(node);
    stack[n.depth] = node;
  }
  const walk = (items) => `<ul>${items.map((x) => `<li><span class="tree-line">${esc(x.name)}</span>${x.children.length ? walk(x.children) : ''}</li>`).join('')}</ul>`;
  return `<div class="tree-preview">${walk(roots)}</div>`;
}

function pickTreePath(nodes, { mode = 'single', selected = null, title = '选择知识点' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const selectedPath = Array.isArray(selected) ? selected : null;
    const chosen = new Set(mode === 'multi' && Array.isArray(selected) ? selected.map((p) => JSON.stringify(p)) : []);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      modal.close();
    };
    const body = `<p class="picker-help">${mode === 'single' ? '点一个知识点作为主分类。' : '可多选辅助标签；不需要就留空。'} 只能从当前科目的知识点树中选择。</p>
      <div class="picker-tree" role="${mode === 'single' ? 'listbox' : 'group'}" aria-label="${esc(title)}">
        ${nodes.map((n, i) => {
          const key = JSON.stringify(n.path);
          if (mode === 'single') {
            return `<button type="button" class="picker-row ${selectedPath && JSON.stringify(selectedPath) === key ? 'selected' : ''}" style="--depth:${n.depth}" data-pick-index="${i}" role="option" aria-selected="${selectedPath && JSON.stringify(selectedPath) === key}">
              <span class="picker-check">${selectedPath && JSON.stringify(selectedPath) === key ? icon('check', 15) : ''}</span><span class="picker-name">${esc(n.name)}</span></button>`;
          }
          return `<label class="picker-row" style="--depth:${n.depth}" data-pick-multi="${i}">
            <input type="checkbox" value="${i}" ${chosen.has(key) ? 'checked' : ''}><span class="picker-name">${esc(n.name)}</span></label>`;
        }).join('')}
      </div>`;
    const footer = mode === 'single'
      ? `<button type="button" class="btn btn-ghost" data-picker-cancel>取消</button>`
      : `<button type="button" class="btn btn-ghost" data-picker-cancel>取消</button><button type="button" class="btn btn-primary" data-picker-done>完成</button>`;
    const modal = openModal({
      title, size: 'md', body, footer, initialFocus: mode === 'single' ? '.picker-row' : '.picker-row input',
      onClose: () => { if (!settled) { settled = true; resolve(null); } },
    });
    modal.footEl.querySelector('[data-picker-cancel]')?.addEventListener('click', () => finish(null));
    if (mode === 'single') {
      modal.bodyEl.querySelectorAll('[data-pick-index]').forEach((btn) => btn.addEventListener('click', () => {
        finish(nodes[Number(btn.dataset.pickIndex)].path);
      }));
    } else {
      modal.bodyEl.querySelectorAll('[data-pick-multi] input').forEach((cb) => cb.addEventListener('change', () => {
        const idx = Number(cb.value);
        if (cb.checked) chosen.add(JSON.stringify(nodes[idx].path)); else chosen.delete(JSON.stringify(nodes[idx].path));
        cb.closest('.picker-row')?.classList.toggle('selected', cb.checked);
      }));
      modal.footEl.querySelector('[data-picker-done]')?.addEventListener('click', () => {
        finish(nodes.filter((n) => chosen.has(JSON.stringify(n.path))).map((n) => n.path));
      });
    }
  });
}

async function readTextFile(file) {
  if (!file) return '';
  if (file.size > 2 * 1024 * 1024) throw new Error('知识点树文件太大了（上限 2 MB）。');
  return file.text();
}

function bindTreeEditor({ root, textarea, fileInput, previewBtn, previewArea, errorEl, createBtn, onPreviewReady, onTextChange }) {
  let previewOk = false;
  let previewText = '';
  const setError = (msg) => { errorEl.textContent = msg || ''; };
  const invalidate = () => { previewOk = false; previewText = ''; previewArea.innerHTML = ''; if (createBtn) createBtn.disabled = true; onPreviewReady?.(false); };
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try { textarea.value = await readTextFile(file); invalidate(); setError(''); onTextChange?.(); }
    catch (err) { setError(messageOf(err)); }
    fileInput.value = '';
  });
  textarea.addEventListener('input', () => { invalidate(); setError(''); onTextChange?.(); });
  previewBtn.addEventListener('click', async () => {
    setError('');
    const text = textarea.value;
    if (!text.trim()) { setError('请先选择 Markdown/TXT 文件，或粘贴知识点树。'); return; }
    previewBtn.disabled = true;
    try {
      const res = await api('/api/tree/preview', { method: 'POST', body: { text } });
      previewArea.innerHTML = treePreviewHtml(res.nodes);
      previewOk = true; previewText = text;
      if (createBtn) createBtn.disabled = false;
      onPreviewReady?.(true);
      setError('');
    } catch (err) {
      setError(messageOf(err));
      invalidate();
    } finally { previewBtn.disabled = false; }
  });
  return {
    isReady: () => previewOk,
    getText: () => previewText || textarea.value,
  };
}

function openNewSubjectModal() {
  let editor = null;
  const modal = openModal({
    title: '新建科目',
    size: 'lg',
    dismissible: true,
    body: `<div class="form-field">
        <label class="form-label" for="new-subject-name">科目名称</label>
        <input class="form-input" id="new-subject-name" type="text" maxlength="60" placeholder="例如：数学二" autocomplete="off">
      </div>
      <div class="form-field">
        <div class="form-label"><span>知识点树（Markdown）</span><span class="optional">不预置模板，由你自己写</span></div>
        <div class="file-button-row">
          <button class="btn btn-ghost btn-sm" type="button" id="new-subject-file-btn">${icon('fileText', 15)}选择文件</button>
          <input type="file" id="new-subject-file" accept=".md,.txt,text/plain,text/markdown" hidden>
          <span class="hint">支持 UTF-8 的 .md / .txt，也可以直接粘贴：每行以「- 」开头，两个空格或 Tab 表示下一级。</span>
        </div>
        <textarea class="form-textarea tree-textarea" id="new-subject-tree" spellcheck="false" placeholder="- 高等数学&#10;  - 一元函数微分学&#10;    - 导数定义&#10;- 线性代数&#10;  - 矩阵"></textarea>
      </div>
      <div class="form-row">
        <button class="btn btn-ghost btn-sm" type="button" id="new-subject-preview">${icon('eye', 15)}预览知识点树</button>
        <span class="hint">先预览，确认解析无误后再创建。</span>
      </div>
      <div id="new-subject-preview-area" style="margin-top:10px"></div>
      <p class="field-error" id="new-subject-error" role="alert"></p>`,
    footer: `<button class="btn btn-ghost" type="button" id="new-subject-cancel">取消</button><button class="btn btn-primary" type="button" id="new-subject-create" disabled>创建科目</button>`,
    initialFocus: '#new-subject-name',
  });
  const nameInput = modal.bodyEl.querySelector('#new-subject-name');
  const textarea = modal.bodyEl.querySelector('#new-subject-tree');
  const fileInput = modal.bodyEl.querySelector('#new-subject-file');
  const fileBtn = modal.bodyEl.querySelector('#new-subject-file-btn');
  const previewBtn = modal.bodyEl.querySelector('#new-subject-preview');
  const previewArea = modal.bodyEl.querySelector('#new-subject-preview-area');
  const errorEl = modal.bodyEl.querySelector('#new-subject-error');
  const createBtn = modal.footEl.querySelector('#new-subject-create');
  fileBtn.addEventListener('click', () => fileInput.click());
  editor = bindTreeEditor({ root: modal.layer, textarea, fileInput, previewBtn, previewArea, errorEl, createBtn });
  modal.footEl.querySelector('#new-subject-cancel').addEventListener('click', () => modal.close('cancel'));
  nameInput.addEventListener('input', () => { errorEl.textContent = ''; });
  createBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    errorEl.textContent = '';
    if (!name) { errorEl.textContent = '请填写科目名称。'; nameInput.focus(); return; }
    if (!editor.isReady()) { errorEl.textContent = '请先点「预览知识点树」，确认树形预览没有错误。'; return; }
    createBtn.disabled = true;
    createBtn.textContent = '正在创建……';
    try {
      const res = await api('/api/subjects', { method: 'POST', body: { name, treeText: editor.getText() } });
      await refreshBootstrap();
      state.subjectId = res.subject.id;
      state.boot.lastSubjectId = res.subject.id;
      resetUploadDraft();
      modal.close('created');
      navigate('#/today');
      toast(`科目「${res.subject.name}」已创建。现在可以上传错题，或继续完善设置。`, 'success');
    } catch (err) {
      errorEl.textContent = messageOf(err);
      createBtn.disabled = false;
      createBtn.textContent = '创建科目';
    }
  });
}

/* ---------- today / feedback ---------- */
function feedbackToastText(res) {
  const it = res.items?.[0];
  if (!it) return '反馈已记录。';
  const change = `${weightText(it.oldWeightTenths)} → ${weightText(it.newWeightTenths)}`;
  if (res.aiStatus === 'ok') return `反馈已记录，权重 ${change}。`;
  if (res.aiStatus === 'fallback') return `反馈已记录，权重 ${change}（AI 未成功调整，按四档更新）。`;
  if (res.aiStatus === 'skipped') return `反馈已记录，权重 ${change}（本次未调用 AI，按四档更新）。`;
  if (res.aiStatus === 'not_configured') return `反馈已记录，权重 ${change}（未配置 AI，按四档更新）。`;
  return `反馈已记录，权重 ${change}。`;
}

function aiNoteForFeedback() {
  if (state.settings?.ai?.configured) {
    return '<div class="inline-note">AI 会结合四档和一句文字，在四档乘数基础上最多再修正 5%；没有文字时按四档基础乘数。</div>';
  }
  return '<div class="inline-note">还没有配置 AI：提交后会直接按四档基础乘数更新权重。以后可以在「设置 → 模型与 API」里填写。</div>';
}

function reportOfferHtml(offer) {
  const title = offer.catchup ? `${offer.monthLabel} 的报告还没有生成` : '本月已经接近结束，要生成本月报告吗？';
  const button = offer.catchup ? '生成上月报告' : '生成本月报告';
  return `<div class="offer-card">
    <div class="offer-card-icon">${icon('fileText', 22)}</div>
    <div class="offer-card-text"><div class="offer-card-title">${esc(title)}</div><div class="offer-card-sub">报告会保存生成时刻的数据快照，并调用一次 AI 写总结。</div></div>
    <div class="offer-card-actions"><button class="btn btn-ghost btn-sm" type="button" data-action="dismiss-offer">先不用</button><button class="btn btn-primary btn-sm" type="button" data-action="generate-offer">${esc(button)}</button></div>
  </div>`;
}

function todayTopHtml(t) {
  const offer = t.reportOffer;
  const showOffer = offer && (offer.mode === 'prompt' || t.uiShowOffer);
  const subtle = offer && offer.mode === 'subtle' && !t.uiShowOffer;
  const current = t.current;
  return `<div class="today-top">
    <div class="today-top-left">
      <span class="progress-pill" title="今日已完成 ${t.progress.done}/${t.progress.target} 道"><strong>${t.progress.done}</strong><span class="progress-target">/ ${t.progress.target}</span></span>
      ${current?.extra ? '<span class="extra-tag">加练</span>' : ''}
    </div>
    <div class="today-top-right">
      ${subtle ? `<button class="report-link" type="button" data-action="show-offer">${icon('fileText', 15)}${esc(offer.title)}</button>` : ''}
      ${t.pendingFeedbackCount > 0 ? `<button class="pending-pill" type="button" data-action="pending" title="查看待补反馈"><span class="pending-dot"></span>待复盘 ${t.pendingFeedbackCount}</button>` : ''}
      ${current ? `<button class="report-link" type="button" data-action="info">${icon('info', 15)}题目信息</button>` : ''}
    </div>
  </div>
  ${showOffer ? reportOfferHtml(offer) : ''}`;
}

function todayQuestionHtml(t) {
  const current = t.current;
  const q = current.question;
  const images = q.images || [];
  const first = images[0];
  const sourceHtml = q.source ? linkify(q.source) : '<span class="muted">未填写来源</span>';
  return `<div class="today-question-layout">
      <div class="question-area">
        <div class="question-meta-line">
          <div class="question-source">${sourceHtml}</div>
          ${weightBar(q.weightTenths)}
        </div>
        <button class="image-stage" type="button" data-action="lightbox" aria-label="打开题目大图预览">
          ${first ? `<img class="hero-image" src="${esc(first.url)}" alt="题目图片" draggable="false">` : `<div class="empty-state"><div class="empty-icon">${icon('image', 26)}</div><div class="empty-title">图片文件缺失</div><p class="empty-text">请到「更多 → 数据自检」运行健康检查。</p></div>`}
          ${images.length > 1 ? `<span class="image-count">共 ${images.length} 张 · 点击查看</span>` : ''}
        </button>
      </div>
      <aside class="today-note-side" id="today-note-side" aria-label="题目笔记" hidden></aside>
    </div>
    <div class="today-actions">
      <button class="btn btn-ghost btn-lg btn-note" type="button" data-action="note" aria-expanded="false" aria-controls="today-note-side">${icon('notebook', 16)}<span>笔记</span></button>
      <button class="btn btn-primary btn-lg btn-done" type="button" data-action="done">做完了</button>
    </div>`;
}

function todayCompleteHtml(t) {
  const extra = Math.max(0, t.progress.done - t.progress.target);
  const extraText = extra > 0 ? `，其中加练 ${extra} 道` : '';
  const pendingText = t.pendingFeedbackCount > 0 ? `还有 ${t.pendingFeedbackCount} 道已完成题等着补反馈，可以点「今日复盘」一起提交。` : '今天的反馈都处理完了，可以点「今日复盘」回看。';
  return `<div class="today-center-wrap"><div class="today-center-card">
    <div class="today-center-icon">${icon('checkCircle', 32)}</div>
    <h2 class="today-center-title">今天的目标完成了</h2>
    <p class="today-center-text">今天完成了 ${t.progress.done} 道题${extraText}。${pendingText}</p>
    <div class="today-center-actions">
      <button class="btn btn-primary" type="button" data-action="pending">${icon('chart', 16)}今日复盘</button>
      <button class="btn btn-ghost" type="button" data-action="extra">${icon('refresh', 16)}再抽一道</button>
      <a class="btn btn-ghost" href="#/upload">${icon('plus', 16)}上传错题</a>
    </div>
  </div></div>`;
}

function todayEmptyHtml(t) {
  return `<div class="today-center-wrap"><div class="today-center-card">
    <div class="today-center-icon muted-icon">${icon('book', 30)}</div>
    <h2 class="today-center-title">今天暂时没有可以抽的题了</h2>
    <p class="today-center-text">你已经做完所有题目了，明天再来看看吧</p>
    <div class="today-center-actions">
      <a class="btn btn-primary" href="#/upload">${icon('plus', 16)}上传错题</a>
      <a class="btn btn-ghost" href="#/bank">${icon('book', 16)}去错题库</a>
      ${t.pendingFeedbackCount > 0 ? `<button class="btn btn-ghost" type="button" data-action="pending">${icon('chart', 16)}待复盘 ${t.pendingFeedbackCount}</button>` : ''}
    </div>
  </div></div>`;
}

function paintToday() {
  const t = state.today;
  if (!t) return;
  if (todayNotePanel) {
    try { todayNotePanel.destroy(); } catch { /* ignore */ }
    todayNotePanel = null;
  }
  let body;
  if (t.current) body = todayQuestionHtml(t);
  else if (t.atTarget) body = todayCompleteHtml(t);
  else body = todayEmptyHtml(t);
  mainEl.innerHTML = `<section class="today-view" aria-label="今日做题">${todayTopHtml(t)}${body}</section>`;
  bindTodayActions();
}

function bindTodayActions() {
  const t = state.today;
  if (!t) return;
  mainEl.querySelector('[data-action="done"]')?.addEventListener('click', handleDone);
  mainEl.querySelector('[data-action="note"]')?.addEventListener('click', () => void toggleTodayNote());
  mainEl.querySelector('[data-action="extra"]')?.addEventListener('click', handleExtra);
  mainEl.querySelectorAll('[data-action="pending"]').forEach((b) => b.addEventListener('click', openReviewModal));
  mainEl.querySelector('[data-action="info"]')?.addEventListener('click', openInfoModal);
  mainEl.querySelector('[data-action="lightbox"]')?.addEventListener('click', () => {
    if (t.current?.question?.images?.length) openLightbox(t.current.question.images, 0);
  });
  mainEl.querySelector('[data-action="show-offer"]')?.addEventListener('click', async () => {
    if (!(await guardOpenNotePanelsForLeave())) return;
    state.today.uiShowOffer = true;
    paintToday();
  });
  mainEl.querySelector('[data-action="generate-offer"]')?.addEventListener('click', () => {
    if (state.today?.reportOffer) void generateReportFlow(state.today.reportOffer.month);
  });
  mainEl.querySelector('[data-action="dismiss-offer"]')?.addEventListener('click', dismissReportOffer);
}

let todayNoteLoading = false;

function setTodayNoteButton(open) {
  const btn = mainEl.querySelector('[data-action="note"]');
  if (!btn) return;
  btn.classList.toggle('is-active', open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function hideTodayNoteUi() {
  todayNotePanel = null;
  todayNoteLoading = false;
  const side = document.getElementById('today-note-side');
  if (side) { side.hidden = true; side.replaceChildren(); }
  mainEl.querySelector('.today-question-layout')?.classList.remove('note-open');
  setTodayNoteButton(false);
}

async function guardOpenNotePanelsForLeave() {
  if (todayNotePanel) {
    const closed = await todayNotePanel.requestClose();
    if (!closed) return false;
  }
  if (bankNoteDrawer) {
    const closed = await bankNoteDrawer.panel.requestClose();
    if (!closed) return false;
  }
  return true;
}

async function openTodayNote(qid) {
  if (todayNoteLoading || todayNotePanel || state.view !== 'today') return;
  const side = document.getElementById('today-note-side');
  if (!side) return;
  const subjectId = state.subjectId;
  todayNoteLoading = true;
  side.hidden = false;
  side.innerHTML = '<div class="note-loading"><span class="spinner"></span><span>正在读取笔记…</span></div>';
  mainEl.querySelector('.today-question-layout')?.classList.add('note-open');
  setTodayNoteButton(true);
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}/note`);
    todayNoteLoading = false;
    if (state.view !== 'today' || state.subjectId !== subjectId || state.today?.current?.question?.id !== qid || !side.isConnected) return;
    side.replaceChildren();
    todayNotePanel = createNotePanel({
      container: side,
      subjectId,
      questionId: qid,
      initialNote: res.note,
      view: noteViewPref(),
      onViewChange: (view) => { void saveUiPreference({ note_image_view: view }); },
      onClose: hideTodayNoteUi,
    });
  } catch (err) {
    todayNoteLoading = false;
    if (side.isConnected && state.today?.current?.question?.id === qid) {
      hideTodayNoteUi();
      errToast(err);
    }
  }
}

async function toggleTodayNote() {
  if (todayNoteLoading) return;
  if (todayNotePanel) {
    await todayNotePanel.requestClose();
    return;
  }
  const current = state.today?.current;
  if (!current) return;
  await openTodayNote(current.question.id);
}

async function loadTodayAndPaint(seq, { silent = false } = {}) {
  const subjectId = state.subjectId;
  const loadId = ++state.todayLoadSeq;
  try {
    const data = await api(`/api/subjects/${encodeURIComponent(subjectId)}/today`);
    if (seq !== state.activeSeq || subjectId !== state.subjectId || loadId !== state.todayLoadSeq) return;
    // Silent refreshes (after a modal closes or another action) should not collapse an offer the user just expanded.
    const keepExpanded = silent && state.today?.uiShowOffer
      && state.today.reportOffer?.month === data.reportOffer?.month;
    state.today = { ...data, uiShowOffer: Boolean(keepExpanded) };
    paintToday();
  } catch (err) {
    if (seq !== state.activeSeq || subjectId !== state.subjectId || loadId !== state.todayLoadSeq) return;
    if (silent) { errToast(err); return; }
    mainEl.innerHTML = `<section class="today-view"><div class="today-center-wrap"><div class="today-center-card">
      <div class="today-center-icon muted-icon">${icon('alertTriangle', 28)}</div>
      <h2 class="today-center-title">今天的题目暂时读不出来</h2>
      <p class="today-center-text">${esc(messageOf(err))}</p>
      <div class="today-center-actions"><button class="btn btn-primary" type="button" id="today-retry">重试</button><a class="btn btn-ghost" href="#/more">去自检</a></div>
    </div></div></section>`;
    mainEl.querySelector('#today-retry')?.addEventListener('click', () => void renderToday(seq));
  }
}

async function renderToday(seq) {
  if (!state.subjectId) {
    mainEl.innerHTML = `<section class="today-view"><div class="today-center-wrap"><div class="today-center-card">
      <div class="today-center-icon">${icon('today', 32)}</div>
      <h2 class="today-center-title">先建一个科目</h2>
      <p class="today-center-text">这个系统由你自己写知识点树，不预置模板。新建科目后导入 Markdown 大纲，就可以开始上传错题、每天按权重抽题。</p>
      <div class="today-center-actions"><button class="btn btn-primary" type="button" data-new-subject>${icon('plus', 17)}新建科目</button><a class="btn btn-ghost" href="#/settings">查看设置</a></div>
    </div></div></section>`;
    mainEl.querySelector('[data-new-subject]')?.addEventListener('click', openNewSubjectModal);
    return;
  }
  mainEl.innerHTML = `<section class="today-view"><div class="boot-loading"><div class="spinner"></div><p>正在准备今日题目……</p></div></section>`;
  await loadTodayAndPaint(seq);
}

async function refreshToday({ silent = true } = {}) {
  if (state.view !== 'today' || !state.subjectId) return;
  await loadTodayAndPaint(state.activeSeq, { silent });
}

async function handleDone(event) {
  const btn = event.currentTarget;
  const t = state.today;
  if (!t?.current || btn.disabled) return;
  if (todayNotePanel) {
    btn.disabled = true;
    const closed = await todayNotePanel.requestClose();
    if (!closed) { btn.disabled = false; return; }
    btn.disabled = false;
  }
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '正在记录……';
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/today/done`, {
      method: 'POST', body: { drawId: t.current.draw.id },
    });
    await openFeedbackModal({ completionId: res.completion.id, source: t.current.question.source });
    await refreshToday();
    void refreshBootstrap();
  } catch (err) {
    if (err.code === 'NO_CURRENT_QUESTION' || err.code === 'DRAW_MISMATCH') {
      toast('这道题的状态已经变化，已为你刷新。', 'info');
      await refreshToday();
    } else {
      errToast(err);
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }
}

async function handleExtra(event) {
  const btn = event.currentTarget;
  if (!state.subjectId || btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/today/extra`, { method: 'POST' });
    if (res.drawn) { await refreshToday({ silent: false }); }
    else { toast('暂时没有可抽的题了，不破坏隔离去凑数；明天再来看看。', 'info'); btn.disabled = false; }
  } catch (err) {
    errToast(err);
    btn.disabled = false;
  }
}

function openInfoModal() {
  const cur = state.today?.current;
  if (!cur) return;
  const q = cur.question;
  const d = cur.draw;
  const ev = q.latestWeightEvent;
  const latestHtml = ev
    ? `<div class="history-item"><div class="history-main"><span class="history-change">${ev.oldTenths === null ? `初始权重 → ${weightText(ev.newTenths)}` : `${weightText(ev.oldTenths)} → ${weightText(ev.newTenths)}`}</span><span class="history-time">${formatDateTime(ev.createdAt)}</span></div><div class="history-reason">${esc(ev.reason)}</div></div>`
    : '<div class="empty-history">还没有权重变化记录。</div>';
  const category = q.mainCategory?.join(' / ') || '—';
  const aux = q.auxTags?.length ? q.auxTags.map((t) => esc(t.join(' / '))).join('、') : '无';
  const body = `<div class="form-field info-weight-field">
      <div class="form-label">当前权重</div>
      <div class="info-weight-block">
        ${weightSliderHtml('info-weight', q.weightTenths, { ariaLabel: '当前权重', disabled: true })}
        ${weightHintHtml()}
      </div>
    </div>
    <div class="form-field">
      <div class="form-label">最近一次权重变化</div>
      ${latestHtml}
    </div>
    <div class="divider"></div>
    <div class="form-field"><div class="form-label">主分类</div><div class="info-value">${esc(category)}</div></div>
    <div class="form-field"><div class="form-label">辅助标签</div><div class="info-value">${aux}</div></div>
    <div class="form-field">
      <div class="form-label">抽题明细</div>
      <div class="info-grid">
        <div><span>抽题时间</span><strong>${formatDateTime(d.drawnAt)}</strong></div>
        <div><span>可抽题数量</span><strong>${d.eligibleCount} 道</strong></div>
        <div><span>当时这道题的权重</span><strong>${weightText(d.questionWeightTenths)}</strong></div>
        <div><span>抽中概率</span><strong>${(Number(d.probability) * 100).toFixed(2)}%</strong></div>
        <div><span>当日可抽权重总和</span><strong>${weightText(d.eligibleWeightSumTenths)}</strong></div>
      </div>
      <p class="hint" style="margin-top:9px">抽中概率 = 这道题当时权重 ÷ 当时所有可抽题权重之和，使用 A-Res 按权重比例不放回随机抽取。这条历史不会因后续权重或可抽池变化而改写。</p>
    </div>`;
  openModal({
    title: '题目信息', size: 'md', body,
    footer: '<button class="btn btn-ghost" type="button" data-close-info>关闭</button>',
    initialFocus: '[data-close-info]',
  }).footEl.querySelector('[data-close-info]')?.addEventListener('click', function () { this.closest('.modal-layer')?.querySelector('[data-modal-close]')?.click(); });
}

function openFeedbackModal({ completionId, source }) {
  return new Promise((resolve) => {
    let settled = false;
    let submitting = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    const modal = openModal({
      title: '这道题做得怎么样？',
      size: 'lg',
      dismissible: true,
      onClose: () => finish({ submitted: false }),
      initialFocus: '#fb-note',
      body: `<div class="feedback-header"><div><div class="feedback-source">${linkify(source)}</div><div class="feedback-sub">已记为完成并开始隔离；先填反馈，再出下一题。</div></div></div>
        ${stateOptionsHtml({ name: 'fb-state', idPrefix: 'fb-state' })}
        <div class="form-field">
          <label class="form-label" for="fb-note">补充一句（可选）<span class="optional">可打字，也可按 Win+H 语音输入</span></label>
          <textarea class="form-textarea" id="fb-note" maxlength="1000" placeholder="比如：卡在求导这一步；公式记错了；其实会，只是算错了……"></textarea>
        </div>
        ${aiNoteForFeedback()}
        <p class="field-error" id="fb-error" role="alert"></p>`,
      footer: `<button class="btn btn-ghost" type="button" id="fb-later">稍后再说</button><button class="btn btn-primary" type="button" id="fb-submit">提交并继续</button>`,
    });
    const errorEl = modal.bodyEl.querySelector('#fb-error');
    const noteEl = modal.bodyEl.querySelector('#fb-note');
    const submitBtn = modal.footEl.querySelector('#fb-submit');
    modal.footEl.querySelector('#fb-later').addEventListener('click', () => modal.close('later'));
    async function send(extra = {}) {
      if (submitting) return;
      errorEl.textContent = '';
      const selected = modal.bodyEl.querySelector('input[name="fb-state"]:checked')?.value;
      if (!selected) { errorEl.textContent = '请先选择一个最接近的状态：很顺、基本会、需要提示或完全不会。'; return; }
      submitting = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '正在保存……';
      try {
        const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/feedback`, {
          method: 'POST',
          body: { items: [{ completionId, state: selected, note: noteEl.value.trim() }], ...extra },
        });
        toast(feedbackToastText(res), res.aiStatus === 'ok' ? 'success' : 'info', 3800);
        finish({ submitted: true, result: res });
        modal.close('submitted');
      } catch (err) {
        if (err.code === 'COST_LIMIT') {
          submitting = false;
          submitBtn.disabled = false;
          submitBtn.textContent = '提交并继续';
          const choice = await openCostDialog({
            kind: 'feedback',
            spentCny: err.details?.spentCny ?? 0,
            limitCny: err.details?.limitCny ?? 0,
            month: err.details?.month || '',
          });
          if (choice === 'confirm') return send({ confirmOverLimit: true });
          if (choice === 'skip') return send({ skipAi: true });
          return;
        }
        errorEl.textContent = messageOf(err);
        submitting = false;
        submitBtn.disabled = false;
        submitBtn.textContent = '提交并继续';
      }
    }
    submitBtn.addEventListener('click', () => void send());
  });
}

async function openReviewModal() {
  if (!(await guardOpenNotePanelsForLeave())) return;
  if (!state.subjectId) return;
  let data;
  try {
    data = await withBusy('正在读取待复盘……', () => api(`/api/subjects/${encodeURIComponent(state.subjectId)}/review`));
  } catch (err) { errToast(err); return; }
  const pending = data.pending || [];
  const submittedToday = (data.todayItems || []).filter((it) => it.state);
  let body = '';
  if (pending.length) {
    body += `<div class="review-section">
      <div class="review-section-title"><span>待补反馈（${pending.length} 道）</span><span class="hint">一次提交只调用一次 AI</span></div>
      ${!state.settings?.ai?.configured ? '<p class="inline-note" style="margin-bottom:10px">还没有配置 AI：提交后会按四档基础乘数更新权重。</p>' : ''}
      ${pending.map((it, idx) => `<div class="review-item" data-review-index="${idx}">
        <div class="review-item-head"><div class="review-item-source">${linkify(it.source)}</div><div class="review-item-date">${formatDateKey(it.completedDate)}${it.wasExtra ? ' · 加练' : ''} 完成</div></div>
        ${stateOptionsHtml({ name: `rv-state-${idx}`, idPrefix: `rv-${idx}`, compact: true })}
        <textarea class="form-textarea" data-review-note="${idx}" maxlength="1000" placeholder="补充一句（可选），例如卡在哪里、是不是粗心"></textarea>
        <p class="field-error" data-review-error="${idx}" role="alert"></p>
      </div>`).join('')}
    </div>`;
  }
  if (submittedToday.length) {
    body += `<div class="review-section"><div class="review-section-title"><span>今天已提交的反馈</span></div>
      ${submittedToday.map((it) => `<div class="review-submitted">
        <div class="review-submitted-head"><span class="review-submitted-source">${linkify(it.source)}</span><span class="review-submitted-state">${esc(it.stateLabel)} · ${weightText(it.oldWeightTenths)} → ${weightText(it.newWeightTenths)}</span></div>
        ${it.note ? `<div class="review-submitted-note">${esc(it.note)}</div>` : ''}
      </div>`).join('')}
    </div>`;
  }
  if (!body) body = '<div class="empty-state" style="padding:26px 10px"><div class="empty-icon">' + icon('chart', 24) + '</div><div class="empty-title">还没有需要复盘的题</div><p class="empty-text">完成今天的题并提交反馈后，这里会显示复盘记录。</p></div>';
  const footer = pending.length
    ? `<button class="btn btn-ghost" type="button" data-review-close>关闭</button><button class="btn btn-primary" type="button" data-review-submit>提交全部反馈</button>`
    : '<button class="btn btn-ghost" type="button" data-review-close>关闭</button>';
  const modal = openModal({
    title: '今日复盘', size: 'lg', body, footer,
    onClose: () => { if (state.view === 'today') { void refreshToday(); void refreshBootstrap(); } },
  });
  modal.footEl.querySelector('[data-review-close]')?.addEventListener('click', () => modal.close('close'));
  const submitBtn = modal.footEl.querySelector('[data-review-submit]');
  if (!submitBtn) return;
  let submitting = false;
  async function send(extra = {}) {
    if (submitting) return;
    const items = [];
    for (let i = 0; i < pending.length; i += 1) {
      const card = modal.bodyEl.querySelector(`[data-review-index="${i}"]`);
      const stateEl = modal.bodyEl.querySelector(`input[name="rv-state-${i}"]:checked`);
      const errorEl = modal.bodyEl.querySelector(`[data-review-error="${i}"]`);
      if (!stateEl) {
        errorEl.textContent = '请为这道题选择一个状态。';
        card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      errorEl.textContent = '';
      const noteEl = card?.querySelector('[data-review-note]');
      items.push({ completionId: pending[i].completionId, state: stateEl.value, note: noteEl?.value.trim() || '' });
    }
    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '正在提交……';
    try {
      const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/feedback`, { method: 'POST', body: { items, ...extra } });
      toast(`已提交 ${items.length} 道题的反馈，${res.aiStatus === 'ok' ? '权重已更新。' : '按四档更新权重。'}`, res.aiStatus === 'ok' ? 'success' : 'info', 3800);
      modal.close('submitted');
    } catch (err) {
      if (err.code === 'COST_LIMIT') {
        submitting = false; submitBtn.disabled = false; submitBtn.textContent = '提交全部反馈';
        const choice = await openCostDialog({
          kind: 'feedback', spentCny: err.details?.spentCny ?? 0, limitCny: err.details?.limitCny ?? 0, month: err.details?.month || '',
        });
        if (choice === 'confirm') return send({ confirmOverLimit: true });
        if (choice === 'skip') return send({ skipAi: true });
        return;
      }
      toast(messageOf(err), 'error');
      submitting = false; submitBtn.disabled = false; submitBtn.textContent = '提交全部反馈';
    }
  }
  submitBtn.addEventListener('click', () => void send());
}

async function generateReportFlow(month) {
  if (!state.subjectId) return;
  if (!(await guardOpenNotePanelsForLeave())) return;
  try {
    let res;
    try {
      res = await withBusy('正在生成月报……', () => api(`/api/subjects/${encodeURIComponent(state.subjectId)}/reports/generate`, {
        method: 'POST', body: { month },
      }));
    } catch (err) {
      if (err.code !== 'COST_LIMIT') throw err;
      const choice = await openCostDialog({
        kind: 'report', spentCny: err.details?.spentCny ?? 0, limitCny: err.details?.limitCny ?? 0, month: err.details?.month || month,
      });
      if (choice === 'cancel') return;
      res = await withBusy('正在生成月报……', () => api(`/api/subjects/${encodeURIComponent(state.subjectId)}/reports/generate`, {
        method: 'POST', body: { month, confirmOverLimit: choice === 'confirm', skipAi: choice === 'skip' },
      }));
    }
    void refreshBootstrap();
    navigate(`#/report/${month}`);
    if (res.report?.aiStatus === 'not_configured') toast('月报已生成。当前未配置 AI，只保存了本地统计；配置后可在报告里重试 AI 总结。', 'info', 5200);
    else if (res.report?.aiStatus === 'ok') toast('月报已生成。', 'success');
  } catch (err) {
    errToast(err);
  }
}

async function dismissReportOffer() {
  const offer = state.today?.reportOffer;
  if (!offer || !state.subjectId) return;
  if (!(await guardOpenNotePanelsForLeave())) return;
  try {
    await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/reports/prompt-dismiss`, { method: 'POST', body: { month: offer.month } });
    state.today.reportOffer = { ...offer, mode: 'subtle' };
    state.today.uiShowOffer = false;
    paintToday();
  } catch (err) { errToast(err); }
}

/* ---------- upload ---------- */
function ensureUploadDraft(subjectId = state.subjectId) {
  if (!state.uploadDraft || state.uploadDraft.subjectId !== subjectId) {
    resetUploadDraft();
    state.uploadDraft = {
      subjectId, images: [], mainCategory: null, auxTags: [], weightTenths: 50, aiInitial: null,
      source: '', errorReason: '',
      note: { open: false, html: '', images: [] },
    };
  }
  return state.uploadDraft;
}

function pathKeyOf(p) { return JSON.stringify(p); }

function uploadCategoriesHtml(draft) {
  const mainHtml = draft.mainCategory
    ? `<span class="picker-value">${esc(draft.mainCategory.join(' / '))}</span>`
    : '<span class="placeholder">请选择主分类</span>';
  const chips = draft.auxTags.map((tag, i) => `<span class="chip">${esc(tag.join(' / '))}<button type="button" data-remove-aux="${i}" aria-label="移除辅助标签">${icon('close', 12)}</button></span>`).join('');
  return `<div class="form-field">
      <div class="form-label"><span>主分类</span><span class="optional">必选 1 个，用于月报统计</span></div>
      <button class="picker-trigger" type="button" id="upload-main-pick">${mainHtml}${icon('chevronDown', 16)}</button>
    </div>
    <div class="form-field">
      <div class="form-label"><span>辅助标签</span><span class="optional">可选，可多选</span></div>
      ${chips ? `<div class="chip-list" style="margin-bottom:7px">${chips}</div>` : ''}
      <button class="btn btn-ghost btn-sm" type="button" id="upload-aux-pick" style="align-self:flex-start">${icon('plus', 14)}选择辅助标签</button>
    </div>`;
}

function uploadAiRowHtml() {
  const configured = Boolean(state.settings?.ai?.configured);
  if (!configured) {
    return `<span class="hint">还没有配置 AI：<button class="link-btn" type="button" id="upload-go-settings">去设置 API</button>，也可以直接用下面的滑条手动设置。</span>`;
  }
  return `<button class="btn btn-ghost btn-sm" type="button" id="upload-ai-btn">${icon('sparkles', 15)}AI 建议初始权重</button><span class="hint">模型只会收到上面的错误原因文字，不读取图片。</span>`;
}

function renderUploadPreviews() {
  const draft = state.uploadDraft;
  const el = document.getElementById('upload-previews');
  if (!el || !draft) return;
  el.innerHTML = draft.images.map((img, i) => `<div class="preview-item">
    <img class="preview-img" src="${img.url}" alt="待上传图片 ${i + 1}">
    <span class="preview-order">${i + 1}</span>
    ${i === 0 ? '<span class="preview-main-badge">主图</span>' : ''}
    <button class="preview-remove" type="button" data-remove-image="${i}" aria-label="移除第 ${i + 1} 张图片">${icon('close', 13)}</button>
  </div>`).join('');
  el.querySelectorAll('[data-remove-image]').forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.removeImage);
    const [removed] = draft.images.splice(idx, 1);
    if (removed) { try { URL.revokeObjectURL(removed.url); } catch { /* ignore */ } }
    renderUploadPreviews();
  }));
}

function uploadPageHtml(subject, draft, tree, sources) {
  const sourceOptions = sources.map((s) => `<option value="${esc(s)}"></option>`).join('');
  return `<section class="page upload-page">
    <header class="page-header">
      <div class="page-header-main"><h1 class="page-title">上传错题</h1><p class="page-subtitle">给「${esc(subject.name)}」添加一道错题。图片只保存在本机。</p></div>
    </header>
    <div class="upload-shell card">
      <aside class="upload-media-panel">
        <div class="upload-panel-head"><span class="upload-step">1</span><div><h2 class="upload-panel-title">题目图片</h2><p class="upload-panel-sub">第一张是主图；这个科目目前已有 ${tree.questionCount} 道题。</p></div></div>
        <div class="upload-previews" id="upload-previews"></div>
        <button class="dropzone" type="button" id="upload-dropzone">
          <span class="dropzone-icon">${icon('upload', 28)}</span>
          <span class="dropzone-title">选择图片，或把图片拖到这里</span>
          <span class="hint">JPG / PNG / WebP · 最多 9 张 · 单张不超过 20 MB</span>
        </button>
        <input type="file" id="upload-files" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden>
        <div class="upload-tips">
          <div class="upload-tip">${icon('image', 16)}<span><strong>JPG / PNG / WebP</strong> · 第一张是主图，其余作为续图或补充图</span></div>
          <div class="upload-tip">${icon('shield', 16)}<span>图片原样保存，不压缩、不识别内容、不发送给 AI</span></div>
          <div class="upload-tip">${icon('clock', 16)}<span>今天不上抽题池，明天起按权重参加抽题</span></div>
        </div>
      </aside>
      <section class="upload-form-panel">
        <div class="upload-panel-head"><span class="upload-step">2</span><div><h2 class="upload-panel-title">题目信息</h2><p class="upload-panel-sub">来源、分类和错因会用于搜索、月报和抽题权重。</p></div></div>
        <div class="form-field">
          <label class="form-label" for="upload-source">题目来源 <span class="optional">单行文本</span></label>
          <input class="form-input" id="upload-source" type="text" list="source-suggestions" maxlength="500" placeholder="例如：张宇1000题 数二 P32 第5题" autocomplete="off" value="${esc(draft.source || '')}">
          <datalist id="source-suggestions">${sourceOptions}</datalist>
        </div>
        <div id="upload-categories">${uploadCategoriesHtml(draft)}</div>
        <div class="form-field">
          <label class="form-label" for="upload-reason">错误原因 <span class="optional">可打字，也可按 Win+H 语音输入</span></label>
          <textarea class="form-textarea" id="upload-reason" maxlength="5000" placeholder="例如：完全没思路，连用哪个公式都不知道；或者：其实会做，只是求导时符号看错。">${esc(draft.errorReason || '')}</textarea>
        </div>
        <div class="form-field upload-note-field">
          <div class="form-label"><span>我的笔记</span><span class="optional">可选，做题时默认隐藏</span></div>
          <div id="upload-note-composer"></div>
        </div>
        <div class="form-field upload-weight-field">
          <div class="form-label"><span>初始权重</span><span class="optional">新题默认 5.0，可手动调</span></div>
          <div class="ai-row" id="upload-ai-row">${uploadAiRowHtml()}</div>
          <div id="upload-ai-result"></div>
          <div class="weight-editor" style="margin-top:10px">${weightSliderHtml('upload-weight', draft.weightTenths)}</div>
          ${weightHintHtml()}
        </div>
        <p class="field-error" id="upload-error" role="alert"></p>
        <div class="form-actions"><button class="btn btn-primary btn-lg" type="button" id="upload-save">${icon('save', 17)}保存错题</button></div>
      </section>
    </div>
  </section>`;
}

function updateUploadCategories() {
  const el = document.getElementById('upload-categories');
  const draft = state.uploadDraft;
  if (!el || !draft) return;
  el.innerHTML = uploadCategoriesHtml(draft);
  bindUploadCategoryControls();
}

async function pickUploadMain() {
  const draft = state.uploadDraft;
  const nodes = state.upload?.tree?.nodes || [];
  const picked = await pickTreePath(nodes, { mode: 'single', selected: draft.mainCategory, title: '选择主分类' });
  if (!picked) return;
  draft.mainCategory = picked;
  const mainKey = pathKeyOf(picked);
  draft.auxTags = draft.auxTags.filter((t) => pathKeyOf(t) !== mainKey);
  updateUploadCategories();
}

async function pickUploadAux() {
  const draft = state.uploadDraft;
  const nodes = state.upload?.tree?.nodes || [];
  const picked = await pickTreePath(nodes, { mode: 'multi', selected: draft.auxTags, title: '选择辅助标签' });
  if (!picked) return;
  const mainKey = draft.mainCategory ? pathKeyOf(draft.mainCategory) : null;
  draft.auxTags = picked.filter((p) => pathKeyOf(p) !== mainKey);
  updateUploadCategories();
}

function bindUploadCategoryControls() {
  const draft = state.uploadDraft;
  document.getElementById('upload-main-pick')?.addEventListener('click', pickUploadMain);
  document.getElementById('upload-aux-pick')?.addEventListener('click', pickUploadAux);
  document.querySelectorAll('[data-remove-aux]').forEach((b) => b.addEventListener('click', () => {
    draft.auxTags.splice(Number(b.dataset.removeAux), 1);
    updateUploadCategories();
  }));
}

function updateUploadWeightUi(valueTenths) {
  setWeightSliderValue(document.getElementById('upload-weight'), valueTenths);
}

function showUploadAiResult(html) {
  const el = document.getElementById('upload-ai-result');
  if (el) el.innerHTML = html;
}

async function requestUploadAiSuggestion(extra = {}) {
  const draft = state.uploadDraft;
  const reason = document.getElementById('upload-reason')?.value.trim() || '';
  if (!reason) { toast('先填写错误原因，再请 AI 给初始权重建议。', 'info'); document.getElementById('upload-reason')?.focus(); return; }
  const btn = document.getElementById('upload-ai-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'AI 正在看错因……'; }
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/weight-suggestion`, {
      method: 'POST', body: { errorReason: reason, ...extra },
    });
    draft.aiInitial = { weightTenths: res.weightTenths, reason: res.reason };
    draft.weightTenths = res.weightTenths;
    const range = document.getElementById('upload-weight');
    if (range) range.value = (res.weightTenths / 10).toFixed(1);
    updateUploadWeightUi(res.weightTenths);
    showUploadAiResult(`<div class="ai-result"><strong>AI 建议初始权重 ${weightText(res.weightTenths)}。</strong> <span class="ai-reason">理由：${esc(res.reason)}</span><br><span class="hint">可以继续拖动滑条微调；最终保存以你的滑条为准。</span></div>`);
  } catch (err) {
    if (err.code === 'COST_LIMIT') {
      if (btn) { btn.disabled = false; btn.textContent = 'AI 建议初始权重'; }
      const choice = await openCostDialog({
        kind: 'suggestion', spentCny: err.details?.spentCny ?? 0, limitCny: err.details?.limitCny ?? 0, month: err.details?.month || '',
      });
      if (choice === 'confirm') return requestUploadAiSuggestion({ confirmOverLimit: true });
      if (!btn) return;
      return;
    }
    if (err.code === 'AI_NOT_CONFIGURED') {
      state.settings.ai.configured = false;
      updateUploadAiRow();
      errToast(err);
      return;
    }
    showUploadAiResult(`<div class="ai-result fallback">AI 这次没能给出建议：${esc(messageOf(err))}<br>可以直接用滑条手动设置初始权重，不影响保存。</div>`);
    if (btn) { btn.disabled = false; btn.textContent = 'AI 建议初始权重'; }
  }
  if (btn) { btn.disabled = false; btn.textContent = 'AI 建议初始权重'; }
}

function updateUploadAiRow() {
  const row = document.getElementById('upload-ai-row');
  if (!row) return;
  row.innerHTML = uploadAiRowHtml();
  bindUploadAiRow();
}

function bindUploadAiRow() {
  document.getElementById('upload-ai-btn')?.addEventListener('click', () => void requestUploadAiSuggestion());
  document.getElementById('upload-go-settings')?.addEventListener('click', () => navigate('#/settings'));
}

function addUploadFiles(fileList) {
  const draft = state.uploadDraft;
  if (!draft) return;
  const files = Array.from(fileList || []);
  let added = 0;
  for (const file of files) {
    if (draft.images.length >= 9) { toast('一道题最多 9 张图片，已经满了。', 'info'); break; }
    if (file.size > 20 * 1024 * 1024) { toast(`图片「${file.name}」超过 20 MB，没有添加。`, 'warn', 4200); continue; }
    const extOk = /\.(jpe?g|png|webp)$/i.test(file.name || '');
    const typeOk = ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);
    if ((file.type && !typeOk) || (!extOk && !typeOk)) {
      toast(`「${file.name}」不是 JPG / PNG / WebP 图片，没有添加。HEIC / PDF 暂不支持。`, 'warn', 4200);
      continue;
    }
    draft.images.push({ file, url: URL.createObjectURL(file) });
    added += 1;
  }
  if (added) renderUploadPreviews();
}

async function saveUpload(seq) {
  const draft = state.uploadDraft;
  if (!draft) return;
  const source = document.getElementById('upload-source')?.value.trim() || '';
  const errorReason = document.getElementById('upload-reason')?.value.trim() || '';
  const errorEl = document.getElementById('upload-error');
  if (errorEl) errorEl.textContent = '';
  const showError = (msg) => { if (errorEl) errorEl.textContent = msg; toast(msg, 'error'); };
  if (!draft.images.length) { showError('至少上传一张题目图片。'); return; }
  if (!draft.mainCategory) { showError('请选择 1 个主分类。'); return; }
  if (!source) { showError('请填写题目来源，例如：张宇1000题 数二 P32 第5题。'); document.getElementById('upload-source')?.focus(); return; }
  if (!errorReason) { showError('请填写错误原因。'); document.getElementById('upload-reason')?.focus(); return; }
  const noteDraft = uploadNoteComposer?.getDraft() || draft.note || { html: '', images: [] };
  const noteHasContent = noteDraftHasContent(noteDraft);
  const btn = document.getElementById('upload-save');
  if (btn) { btn.disabled = true; btn.textContent = '正在保存……'; }
  try {
    const form = new FormData();
    form.append('meta', JSON.stringify({
      source, errorReason, mainCategory: draft.mainCategory, auxTags: draft.auxTags, weightTenths: draft.weightTenths,
      aiInitialWeightTenths: draft.aiInitial?.weightTenths ?? null, aiInitialReason: draft.aiInitial?.reason ?? null,
    }));
    for (const img of draft.images) form.append('images', img.file, img.file.name || 'image');
    await withBusy(noteHasContent ? '正在保存错题、图片和笔记……' : '正在保存错题和图片……', async () => {
      const created = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/questions`, { method: 'POST', form });
      if (!noteHasContent) return created;
      const questionId = created?.question?.id;
      if (!questionId) throw new Error('题目保存成功，但没有收到题目编号，笔记没有保存。');
      try {
        await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/questions/${encodeURIComponent(questionId)}/note`, {
          method: 'PUT', form: buildNoteFormData(noteDraft),
        });
      } catch (noteErr) {
        try {
          await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/questions/${encodeURIComponent(questionId)}`, {
            method: 'DELETE', body: { confirm: true },
          });
        } catch {
          const partial = new Error(`题目已经保存，但笔记没有保存：${messageOf(noteErr)}`);
          partial.partialUpload = true;
          throw partial;
        }
        throw noteErr;
      }
      return created;
    });
    resetUploadDraft();
    toast('错题已保存。今天不会被抽到，明天起进入可抽池。', 'success', 4200);
    void refreshBootstrap();
    await renderUpload(state.activeSeq);
  } catch (err) {
    if (err.partialUpload) {
      toast(messageOf(err) + '。请到错题库里打开这道题补上笔记。', 'warn', 7000);
      resetUploadDraft();
      void refreshBootstrap();
      await renderUpload(state.activeSeq);
      return;
    }
    showError(messageOf(err));
    if (btn) { btn.disabled = false; btn.textContent = '保存错题'; }
  }
}

function bindUploadPage(seq) {
  const draft = state.uploadDraft;
  const dropzone = document.getElementById('upload-dropzone');
  const fileInput = document.getElementById('upload-files');
  dropzone?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => { addUploadFiles(fileInput.files); fileInput.value = ''; });
  dropzone?.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('is-dragover'); });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone?.addEventListener('drop', (e) => { e.preventDefault(); dropzone.classList.remove('is-dragover'); addUploadFiles(e.dataTransfer?.files); });
  renderUploadPreviews();
  bindUploadCategoryControls();
  bindUploadAiRow();
  const noteHost = document.getElementById('upload-note-composer');
  if (noteHost) {
    if (!draft.note) draft.note = { open: false, html: '', images: [] };
    uploadNoteComposer = createNoteComposer({
      container: noteHost,
      draft: draft.note,
      view: noteViewPref(),
      onViewChange: (view) => { void saveUiPreference({ note_image_view: view }); },
    });
  }

  const sourceInput = document.getElementById('upload-source');
  sourceInput?.addEventListener('input', () => { draft.source = sourceInput.value; });
  const reasonInput = document.getElementById('upload-reason');
  reasonInput?.addEventListener('input', () => {
    draft.errorReason = reasonInput.value;
    if (draft.aiInitial) {
      draft.aiInitial = null;
      showUploadAiResult('');
    }
  });
  const range = document.getElementById('upload-weight');
  range?.addEventListener('input', () => {
    draft.weightTenths = Math.round(Number(range.value) * 10);
    updateUploadWeightUi(draft.weightTenths);
  });
  document.getElementById('upload-save')?.addEventListener('click', () => void saveUpload(seq));
}

async function renderUpload(seq) {
  if (uploadNoteComposer) {
    try { uploadNoteComposer.destroy(); } catch { /* ignore */ }
    uploadNoteComposer = null;
  }
  if (!state.subjectId) { mainEl.innerHTML = noSubjectPage('upload', '先新建一个科目', '上传错题前需要一个科目和它自己的知识点树。'); bindNoSubject(mainEl); return; }
  const subject = currentSubject();
  if (!subject) return;
  mainEl.innerHTML = `<div class="page"><div class="boot-loading" style="min-height:260px"><div class="spinner"></div><p>正在准备上传页面……</p></div></div>`;
  try {
    const [tree, sourcesRes] = await Promise.all([
      api(`/api/subjects/${encodeURIComponent(state.subjectId)}/tree`),
      api(`/api/subjects/${encodeURIComponent(state.subjectId)}/sources`),
    ]);
    if (seq !== state.activeSeq) return;
    const draft = ensureUploadDraft();
    // If the tree was replaced while there were no questions, drop categories that no longer exist.
    const nodeKeys = new Set(tree.nodes.map((n) => pathKeyOf(n.path)));
    if (draft.mainCategory && !nodeKeys.has(pathKeyOf(draft.mainCategory))) draft.mainCategory = null;
    draft.auxTags = draft.auxTags.filter((t) => nodeKeys.has(pathKeyOf(t)));
    state.upload = { subjectId: state.subjectId, tree, sources: sourcesRes.sources || [] };
    mainEl.innerHTML = uploadPageHtml(subject, draft, tree, state.upload.sources);
    bindUploadPage(seq);
  } catch (err) {
    if (seq !== state.activeSeq) return;
    mainEl.innerHTML = `<div class="page"><div class="card"><div class="empty-state"><div class="empty-icon">${icon('alertTriangle', 26)}</div><div class="empty-title">上传页面没有准备好</div><p class="empty-text">${esc(messageOf(err))}</p><div class="empty-actions"><button class="btn btn-primary" type="button" id="upload-retry">重试</button></div></div></div></div>`;
    mainEl.querySelector('#upload-retry')?.addEventListener('click', () => void renderUpload(seq));
  }
}

/* ---------- bank ---------- */
function bindNewSubjectButtons(root = mainEl) {
  root.querySelectorAll('[data-new-subject]').forEach((b) => b.addEventListener('click', openNewSubjectModal));
}

function bankState() {
  if (!state.bank || state.bank.subjectId !== state.subjectId) {
    state.bank = { subjectId: state.subjectId, q: '', category: null, nodes: [], items: [], loadSeq: 0, loaded: false };
  }
  return state.bank;
}

function statusPillHtml(status) {
  const cls = `status-${status.key}`;
  return `<span class="status-pill ${cls}"><span class="badge-dot"></span>${esc(status.label)}</span>`;
}

function highlightBankSnippet(text, keyword) {
  const source = String(text || '');
  const needle = String(keyword || '').trim();
  if (!needle) return esc(source);
  const lower = source.toLocaleLowerCase();
  const lowerNeedle = needle.toLocaleLowerCase();
  let out = '';
  let from = 0;
  while (from < source.length) {
    const at = lower.indexOf(lowerNeedle, from);
    if (at < 0) { out += esc(source.slice(from)); break; }
    out += esc(source.slice(from, at)) + '<mark>' + esc(source.slice(at, at + needle.length)) + '</mark>';
    from = at + needle.length;
  }
  return out || esc(source);
}

function bankCardHtml(item, keyword = '') {
  const firstImage = item.images?.[0];
  const thumb = firstImage
    ? `<img src="${esc(firstImage.url)}" alt="" loading="lazy">`
    : icon('image', 24);
  const category = item.mainCategory?.join(' / ') || '未分类';
  const progress = item.inProgress ? '<span class="in-progress-tag">今日进行中</span>' : '';
  const noteMatch = item.noteSnippet
    ? `<div class="question-card-note-match">${icon('notebook', 13)}<span><b>笔记：</b>${highlightBankSnippet(item.noteSnippet, keyword)}</span></div>`
    : '';
  const noteButton = `<button type="button" class="note-icon-btn${item.hasNote ? ' has-note' : ''}" data-note-open="${esc(item.id)}" title="笔记" aria-label="打开这道题的笔记">${icon('notebook', 16)}</button>`;
  return `<div class="question-card" role="button" tabindex="0" data-question-id="${esc(item.id)}" aria-label="查看错题详情">
    <div class="question-thumb">${thumb}</div>
    <div class="question-card-body">
      <div class="question-card-source">${linkify(item.source || '未填写来源')}</div>
      <div class="question-card-category">${icon('folder', 13)}<span>${esc(category)}</span></div>
      <div class="question-card-reason">${esc(item.errorReason || '')}</div>
      ${noteMatch}
      <div class="question-card-footer">${statusPillHtml(item.status)}${progress}${weightBar(item.weightTenths)}${noteButton}</div>
    </div>
  </div>`;
}

function bankListHtml(b) {
  if (!b.items.length) {
    const hasFilter = Boolean(b.q.trim() || b.category);
    return `<div class="card"><div class="empty-state">
      <div class="empty-icon">${icon('book', 26)}</div>
      <div class="empty-title">${hasFilter ? '没有符合条件的错题' : '错题库还是空的'}</div>
      <p class="empty-text">${hasFilter ? '换一个关键词或主分类试试。' : '从左侧点「＋ 上传错题」，或在下面按钮上传第一道错题。新题当天不抽，明天入池。'}</p>
      <div class="empty-actions">${hasFilter ? '<button class="btn btn-ghost" type="button" id="bank-clear-filter">清空搜索和筛选</button>' : '<a class="btn btn-primary" href="#/upload">' + icon('plus', 16) + '上传错题</a>'}</div>
    </div></div>`;
  }
  return `<div class="question-grid">${b.items.map((item) => bankCardHtml(item, b.q)).join('')}</div>`;
}

function paintBankList(b, seq) {
  const listEl = document.getElementById('bank-list');
  const summaryEl = document.getElementById('bank-summary');
  if (!listEl) return;
  listEl.innerHTML = bankListHtml(b);
  if (summaryEl) summaryEl.textContent = `共 ${b.items.length} 道 · ${bankSortPref() === 'recent_upload' ? '最近上传' : '最近做过'}`;
  const filterLabel = document.getElementById('bank-filter-label');
  if (filterLabel) filterLabel.textContent = b.category ? b.category.join(' / ') : '全部主分类';
  document.getElementById('bank-clear-filter')?.addEventListener('click', () => {
    b.q = '';
    b.category = null;
    const input = document.getElementById('bank-search');
    if (input) input.value = '';
    void reloadBankList(seq);
  });
  listEl.querySelectorAll('.question-card').forEach((card) => {
    card.addEventListener('click', (event) => {
      if (event.target.closest('a, [data-note-open]')) return;
      void openQuestionFromBank(card.dataset.questionId);
    });
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        if (event.target.closest('a, [data-note-open]')) return;
        event.preventDefault();
        void openQuestionFromBank(card.dataset.questionId);
      }
    });
  });
  listEl.querySelectorAll('[data-note-open]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void openBankNote(btn.dataset.noteOpen);
    });
  });
}

async function reloadBankList(seq = state.activeSeq) {
  const b = state.bank;
  if (!b || !state.subjectId) return;
  const loadId = ++b.loadSeq;
  const listEl = document.getElementById('bank-list');
  const summaryEl = document.getElementById('bank-summary');
  if (listEl) listEl.innerHTML = '<div class="bank-loading"><div class="spinner" style="margin:0 auto 10px"></div>正在读取错题库……</div>';
  if (summaryEl) summaryEl.textContent = '';
  const params = new URLSearchParams();
  if (b.q.trim()) params.set('q', b.q.trim());
  if (b.category) params.set('mainCategory', JSON.stringify(b.category));
  params.set('sort', bankSortPref());
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/questions?${params.toString()}`);
    if (loadId !== b.loadSeq || seq !== state.activeSeq || b.subjectId !== state.subjectId) return;
    b.items = res.items || [];
    b.loaded = true;
    paintBankList(b, seq);
  } catch (err) {
    if (loadId !== b.loadSeq || seq !== state.activeSeq) return;
    if (listEl) listEl.innerHTML = `<div class="card"><div class="empty-state"><div class="empty-icon">${icon('alertTriangle', 26)}</div><div class="empty-title">错题库读取失败</div><p class="empty-text">${esc(messageOf(err))}</p><div class="empty-actions"><button class="btn btn-primary" type="button" id="bank-retry">重试</button></div></div></div>`;
    document.getElementById('bank-retry')?.addEventListener('click', () => void reloadBankList(seq));
  }
}

async function openQuestionFromBank(qid) {
  if (!qid) return;
  await openQuestionDetail(qid);
  if (state.view === 'bank') await reloadBankList(state.activeSeq);
  void refreshBootstrap();
}

function updateBankNoteIcon(qid, exists) {
  const b = bankState();
  const item = b.items.find((it) => it.id === qid);
  if (item) item.hasNote = Boolean(exists);
  const listEl = document.getElementById('bank-list');
  if (!listEl) return;
  listEl.querySelectorAll('[data-note-open]').forEach((btn) => {
    if (btn.dataset.noteOpen === qid) btn.classList.toggle('has-note', Boolean(exists));
  });
}

function closeBankNoteDrawer(layer, trigger) {
  if (bankNoteDrawer?.layer === layer) bankNoteDrawer = null;
  if (layer?.isConnected) layer.remove();
  if (trigger?.isConnected) {
    setTimeout(() => { try { trigger.focus(); } catch { /* ignore */ } }, 0);
  }
}

async function openBankNote(qid) {
  if (!qid || state.view !== 'bank') return;
  if (bankNoteDrawer) {
    const closed = await bankNoteDrawer.panel.requestClose();
    if (!closed) return;
  }
  const subjectId = state.subjectId;
  const trigger = [...document.querySelectorAll('[data-note-open]')].find((btn) => btn.dataset.noteOpen === qid) || document.activeElement;
  const layer = document.createElement('div');
  layer.className = 'note-drawer-layer';
  layer.innerHTML = `<div class="note-drawer-backdrop" data-note-drawer-backdrop></div><aside class="note-drawer" aria-label="题目笔记"><div class="note-loading"><span class="spinner"></span><span>正在读取笔记…</span></div></aside>`;
  document.body.appendChild(layer);
  const backdrop = layer.querySelector('[data-note-drawer-backdrop]');
  const aside = layer.querySelector('.note-drawer');
  backdrop.addEventListener('click', () => {
    if (bankNoteDrawer?.layer === layer) void bankNoteDrawer.panel.requestClose();
    else layer.remove();
  });
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}/note`);
    if (!layer.isConnected || state.view !== 'bank' || state.subjectId !== subjectId) { layer.remove(); return; }
    aside.replaceChildren();
    const panel = createNotePanel({
      container: aside,
      subjectId,
      questionId: qid,
      initialNote: res.note,
      view: noteViewPref(),
      showOpenQuestion: true,
      onViewChange: (view) => { void saveUiPreference({ note_image_view: view }); },
      onSaved: (note) => updateBankNoteIcon(qid, note.exists),
      onOpenQuestion: () => { void openQuestionFromBank(qid); },
      onClose: () => closeBankNoteDrawer(layer, trigger),
    });
    bankNoteDrawer = { layer, panel, qid, previousFocus: trigger };
  } catch (err) {
    layer.remove();
    errToast(err);
  }
}

function openBankFilter(anchor) {
  const b = state.bank;
  if (!b) return;
  const options = [{ value: '', label: '全部主分类', depth: 0, selected: !b.category }];
  for (const n of b.nodes) {
    options.push({
      value: JSON.stringify(n.path), label: n.path.join(' / '), depth: 0,
      selected: Boolean(b.category && pathKeyOf(b.category) === pathKeyOf(n.path)),
    });
  }
  openDropdown(anchor, options, (value) => {
    b.category = value ? JSON.parse(value) : null;
    void reloadBankList();
  });
}

function bankSortButtonsHtml() {
  const sort = bankSortPref();
  return `<div class="bank-sort-toggle" role="group" aria-label="错题库排序方式">
    <button type="button" class="bank-sort-btn${sort === 'recent_done' ? ' is-active' : ''}" data-bank-sort="recent_done">最近做过</button>
    <button type="button" class="bank-sort-btn${sort === 'recent_upload' ? ' is-active' : ''}" data-bank-sort="recent_upload">最近上传</button>
  </div>`;
}

function bankSubtitleText(sort = bankSortPref()) {
  return `按${sort === 'recent_upload' ? '最近上传' : '最近做过'}排序 · 搜索来源、错因或笔记 · 点开可编辑、看权重历史`;
}

async function setBankSort(sort) {
  const next = sort === 'recent_upload' ? 'recent_upload' : 'recent_done';
  if (next === bankSortPref()) return;
  state.settings = { ...(state.settings || {}), question_sort: next };
  document.querySelectorAll('[data-bank-sort]').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.bankSort === next));
  const subtitle = document.getElementById('bank-subtitle');
  if (subtitle) subtitle.textContent = bankSubtitleText(next);
  void saveUiPreference({ question_sort: next });
  await reloadBankList(state.activeSeq);
}

async function renderBank(seq) {
  if (!state.subjectId) { mainEl.innerHTML = noSubjectPage('book', '还没有科目', '先新建一个科目，再上传错题；错题库会按最近做过的题排在最前面。'); bindNewSubjectButtons(); return; }
  const b = bankState();
  mainEl.innerHTML = `<section class="page"><header class="page-header"><div class="page-header-main"><h1 class="page-title">错题库</h1><p class="page-subtitle" id="bank-subtitle">${esc(bankSubtitleText())}</p></div></header>
    <div class="bank-toolbar">
      <div class="search-box">${icon('search', 17)}<input id="bank-search" type="search" placeholder="搜来源、错因、笔记……" autocomplete="off" value="${esc(b.q)}"></div>
      <button class="filter-button" type="button" id="bank-filter" title="按主分类筛选；选择父分类会包含其下所有子分类">${icon('folder', 16)}<span class="filter-label" id="bank-filter-label">全部主分类</span>${icon('chevronDown', 15)}</button>
      ${bankSortButtonsHtml()}
      <span class="bank-summary" id="bank-summary"></span>
    </div>
    <div id="bank-list"></div>
  </section>`;
  mainEl.scrollTop = 0;
  // Load tree first (also gives category labels), then the list.
  try {
    if (!b.nodes.length || b.subjectId !== state.subjectId) {
      const tree = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/tree`);
      if (seq !== state.activeSeq) return;
      b.nodes = tree.nodes;
    }
  } catch (err) {
    if (seq !== state.activeSeq) return;
    document.getElementById('bank-list').innerHTML = `<div class="card"><div class="empty-state"><div class="empty-icon">${icon('alertTriangle', 26)}</div><div class="empty-title">知识点树读取失败</div><p class="empty-text">${esc(messageOf(err))}</p><div class="empty-actions"><button class="btn btn-primary" type="button" id="bank-retry-tree">重试</button></div></div></div>`;
    document.getElementById('bank-retry-tree')?.addEventListener('click', () => void renderBank(seq));
    return;
  }
  const searchEl = document.getElementById('bank-search');
  const debounced = debounce(() => void reloadBankList(seq), 260);
  searchEl?.addEventListener('input', () => { b.q = searchEl.value; debounced(); });
  document.getElementById('bank-filter')?.addEventListener('click', (e) => openBankFilter(e.currentTarget));
  document.querySelectorAll('[data-bank-sort]').forEach((btn) => btn.addEventListener('click', () => void setBankSort(btn.dataset.bankSort)));
  // A category from a replaced tree may no longer exist; clear it if so.
  if (b.category && !b.nodes.some((n) => pathKeyOf(n.path) === pathKeyOf(b.category))) b.category = null;
  await reloadBankList(seq);
}

/* ---------- question detail / edit ---------- */
async function openQuestionDetail(qid) {
  if (!state.subjectId) return;
  const subjectId = state.subjectId;
  let detail;
  let tree;
  try {
    const [d, t] = await Promise.all([
      api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}`),
      api(`/api/subjects/${encodeURIComponent(subjectId)}/tree`),
    ]);
    detail = d.question;
    tree = t;
  } catch (err) { errToast(err); return; }

  return new Promise((resolve) => {
    let dirty = false;
    let saving = false;
    let source = detail.source;
    let errorReason = detail.errorReason;
    let pendingMain = detail.mainCategory;
    let pendingAux = detail.auxTags || [];
    let weightTenths = detail.weightTenths;
    const kindLabels = { initial: '初始', manual_edit: '手动修改', feedback: '反馈', undo: '撤回' };
    const modal = openModal({
      title: '题目详情', size: 'xl', dismissible: true, body: '',
      onClose: () => resolve(),
    });
    const bodyEl = modal.bodyEl;

    function resetFromDetail() {
      source = detail.source;
      errorReason = detail.errorReason;
      pendingMain = detail.mainCategory;
      pendingAux = detail.auxTags || [];
      weightTenths = detail.weightTenths;
      dirty = false;
    }

    function markDirty() {
      dirty = true;
      const note = bodyEl.querySelector('#detail-dirty');
      if (note) note.textContent = '有未保存的修改';
    }

    function detailHtml() {
      const img = detail.images[0];
      const thumbs = detail.images.map((im, i) => `<div class="detail-thumb-wrap">
          <button class="detail-thumb" type="button" data-preview-index="${i}" aria-label="预览第 ${i + 1} 张图"><img src="${esc(im.url)}" alt="题目图片 ${i + 1}"></button>
          <button class="thumb-delete" type="button" data-delete-image="${esc(im.id)}" title="移除这张图片" aria-label="移除第 ${i + 1} 张图片">${icon('close', 11)}</button>
        </div>`).join('');
      const auxChips = pendingAux.map((tag, i) => `<span class="chip">${esc(tag.join(' / '))}<button type="button" data-detail-remove-aux="${i}" aria-label="移除辅助标签">${icon('close', 12)}</button></span>`).join('');
      const ev = detail.latestWeightEvent;
      const latestText = ev
        ? `${ev.oldTenths === null ? '初始' : weightText(ev.oldTenths)} → ${weightText(ev.newTenths)}（${formatDateTime(ev.createdAt)}） ${ev.reason}`
        : '还没有权重变化记录';
      const weightHistory = detail.weightEvents.length
        ? detail.weightEvents.map((e) => `<div class="history-item">
            <div class="history-main"><span class="history-change">${e.oldTenths === null ? `初始 → ${weightText(e.newTenths)}` : `${weightText(e.oldTenths)} → ${weightText(e.newTenths)}`}</span><span class="history-time">${formatDateTime(e.createdAt)}</span></div>
            <div class="history-reason">${esc(e.reason)}</div><div class="history-kind">${esc(kindLabels[e.kind] || e.kind)}</div>
          </div>`).join('')
        : '<div class="empty-history">还没有权重记录。</div>';
      const drawHistory = detail.drawHistory.length
        ? detail.drawHistory.map((d) => `<div class="history-item">
            <div class="history-main"><span class="history-change">${esc(d.statusLabel)} · 当时权重 ${weightText(d.questionWeightTenths)}</span><span class="history-time">${formatDateTime(d.drawnAt)}</span></div>
            <div class="history-reason">从 ${d.eligibleCount} 道可抽题中抽取；抽中概率 ${(Number(d.probability) * 100).toFixed(2)}% · ${esc(d.algorithm)}</div>
          </div>`).join('')
        : '<div class="empty-history">还没有抽题记录。</div>';
      const canAddImage = detail.images.length < 9;
      return `<p class="detail-sub">上传于 ${formatDateTime(detail.createdAt)}${detail.aiInitialWeightTenths !== null ? ` · AI 初始建议 ${weightText(detail.aiInitialWeightTenths)}${detail.aiInitialReason ? `（${esc(detail.aiInitialReason)}）` : ''}` : ''}</p>
        <div class="detail-grid">
          <div class="detail-gallery">
            <button class="detail-main-image" type="button" data-preview-main aria-label="打开题目图片预览">
              ${img ? `<img src="${esc(img.url)}" alt="题目图片" draggable="false">` : `<div class="empty-state"><div class="empty-icon">${icon('image', 24)}</div><div class="empty-text">没有可显示的图片</div></div>`}
            </button>
            <div class="detail-thumbs">${thumbs}</div>
            <div class="detail-images-actions">
              ${canAddImage ? `<label class="btn btn-ghost btn-sm image-add-label">${icon('plus', 14)}添加图片<input type="file" id="detail-add-images" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden></label>` : '<span class="hint">已达 9 张图片上限</span>'}
              <span class="hint">第一张为主图；图片原样保存。点图可查看大图。</span>
            </div>
          </div>
          <div class="detail-fields">
            <div class="form-field">
              <label class="form-label" for="detail-source">题目来源</label>
              <input class="form-input" id="detail-source" type="text" maxlength="500" value="${esc(source)}">
            </div>
            <div class="form-field">
              <div class="form-label"><span>主分类</span><span class="optional">用于月报统计</span></div>
              <button class="picker-trigger" type="button" id="detail-main-pick"><span class="picker-value">${esc(pendingMain.join(' / '))}</span>${icon('chevronDown', 16)}</button>
            </div>
            <div class="form-field">
              <div class="form-label"><span>辅助标签</span><span class="optional">可选</span></div>
              ${auxChips ? `<div class="chip-list" style="margin-bottom:7px">${auxChips}</div>` : ''}
              <button class="btn btn-ghost btn-sm" type="button" id="detail-aux-pick" style="align-self:flex-start">${icon('plus', 14)}选择辅助标签</button>
            </div>
            <div class="form-field">
              <label class="form-label" for="detail-reason">错误原因</label>
              <textarea class="form-textarea" id="detail-reason" maxlength="5000">${esc(errorReason)}</textarea>
            </div>
            <div class="form-field">
              <div class="form-label"><span>当前权重</span><span class="optional">0.5～10.0，步进 0.1</span></div>
              <div class="weight-editor">${weightSliderHtml('detail-weight', weightTenths)}</div>
              ${weightHintHtml()}
              <p class="hint" style="margin-top:7px">最近一次变化：${esc(latestText)}</p>
            </div>
            <div class="detail-actions">
              <button class="btn btn-primary" type="button" id="detail-save">${icon('save', 16)}保存修改</button>
              <span class="hint" id="detail-dirty">${dirty ? '有未保存的修改' : ''}</span>
              <span class="spacer"></span>
              <button class="btn btn-danger" type="button" id="detail-delete">${icon('trash', 16)}删除这道题</button>
            </div>
            <p class="field-error" id="detail-error" role="alert"></p>
          </div>
        </div>
        <div class="detail-history">
          <div class="detail-history-card">
            <div class="detail-history-title"><span>权重历史</span>${detail.undoable ? `<button class="btn btn-ghost btn-sm" type="button" id="detail-undo">${icon('undo', 14)}撤回最近一次</button>` : ''}</div>
            ${weightHistory}
            ${detail.undoable ? '<p class="hint" style="margin-top:7px">撤回会恢复上一次的旧值，并新增一条「撤回」历史。</p>' : ''}
          </div>
          <div class="detail-history-card">
            <div class="detail-history-title"><span>抽题记录（最近 ${detail.drawHistory.length} 条）</span></div>
            ${drawHistory}
          </div>
        </div>`;
    }

    function renderDetail() {
      const scrollTop = bodyEl.scrollTop;
      bodyEl.innerHTML = detailHtml();
      bodyEl.scrollTop = scrollTop;
      bindDetail();
    }

    function showDetailError(message) {
      const el = bodyEl.querySelector('#detail-error');
      if (el) el.textContent = message || '';
    }

    async function saveFields({ silent = false } = {}) {
      if (saving) return false;
      const newSource = source.trim();
      const newReason = errorReason.trim();
      if (!newSource) { showDetailError('题目来源不能为空。'); return false; }
      if (!newReason) { showDetailError('错误原因不能为空。'); return false; }
      if (!pendingMain) { showDetailError('主分类不能为空。'); return false; }
      saving = true;
      showDetailError('');
      const saveBtn = bodyEl.querySelector('#detail-save');
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '正在保存……'; }
      try {
        const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}`, {
          method: 'PATCH',
          body: { source: newSource, errorReason: newReason, mainCategory: pendingMain, auxTags: pendingAux, weightTenths },
        });
        detail = res.question;
        resetFromDetail();
        saving = false;
        renderDetail();
        if (!silent) toast('修改已保存。', 'success');
        return true;
      } catch (err) {
        saving = false;
        if (saveBtn) { saveBtn.disabled = false; saveBtn.innerHTML = `${icon('save', 16)}保存修改`; }
        showDetailError(messageOf(err));
        if (silent) errToast(err);
        return false;
      }
    }

    async function addImages(files) {
      if (!files?.length) return;
      if (!(await saveIfDirty())) return;
      const form = new FormData();
      for (const file of files) form.append('images', file, file.name || 'image');
      try {
        busyStart('正在添加图片……');
        const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}/images`, { method: 'POST', form });
        detail = res.question;
        resetFromDetail();
        renderDetail();
        toast('图片已添加。', 'success');
      } catch (err) { errToast(err); }
      finally { busyEnd(); }
    }

    async function saveIfDirty() {
      if (!dirty) return true;
      return saveFields({ silent: true });
    }

    async function deleteImage(imageId) {
      const ok = await openConfirm({
        title: '移除这张图片？', message: '图片会移到本项目内的图片回收站，之后可以手动清空；这道题的其他内容不变。',
        confirmLabel: '移除图片', danger: true,
      });
      if (!ok) return;
      if (!(await saveIfDirty())) return;
      try {
        busyStart('正在移除图片……');
        const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}/images/${encodeURIComponent(imageId)}`, { method: 'DELETE' });
        detail = res.question;
        resetFromDetail();
        renderDetail();
        toast('图片已移到回收站。', 'success');
      } catch (err) { errToast(err); }
      finally { busyEnd(); }
    }

    async function undoLatestWeight() {
      if (dirty) { toast('请先保存或放弃当前修改，再撤回权重修改。', 'info'); return; }
      const ev = detail.weightEvents.find((e) => e.kind !== 'undo');
      const ok = await openConfirm({
        title: '撤回最近一次权重修改？', message: ev ? `权重的最近一次修改将恢复为 ${weightText(detail.weightEvents[0].oldTenths)}，并新增一条撤回记录。` : '确认撤回最近一次权重修改？',
        confirmLabel: '撤回', danger: false,
      });
      if (!ok) return;
      try {
        busyStart('正在撤回……');
        const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}/undo-weight`, { method: 'POST' });
        detail = res.question;
        resetFromDetail();
        renderDetail();
        toast('已撤回最近一次权重修改。', 'success');
      } catch (err) { errToast(err); }
      finally { busyEnd(); }
    }

    async function deleteWholeQuestion() {
      const ok = await openConfirm({
        title: '删除这道错题？',
        message: '删除后会从错题库和今日抽题中消失；这道题的相关数据库记录（含权重历史、做题记录、反馈）会一并删除，图片会移到图片回收站。删除前会自动备份当前数据库。',
        detail: '以后可以用旧备份或完整数据包找回记录；图片仍在回收站里。',
        confirmLabel: '确认删除', cancelLabel: '取消', danger: true,
      });
      if (!ok) return;
      try {
        busyStart('正在删除错题……');
        await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(qid)}`, { method: 'DELETE', body: { confirm: true } });
        toast('错题已删除；图片在图片回收站里。', 'success');
        modal.close('deleted');
      } catch (err) { errToast(err); }
      finally { busyEnd(); }
    }

    function bindDetail() {
      const sourceInput = bodyEl.querySelector('#detail-source');
      const reasonInput = bodyEl.querySelector('#detail-reason');
      const weightRange = bodyEl.querySelector('#detail-weight');
      sourceInput?.addEventListener('input', () => { source = sourceInput.value; markDirty(); });
      reasonInput?.addEventListener('input', () => { errorReason = reasonInput.value; markDirty(); });
      weightRange?.addEventListener('input', () => {
        weightTenths = Math.round(Number(weightRange.value) * 10);
        setWeightSliderValue(weightRange, weightTenths);
        markDirty();
      });
      bodyEl.querySelector('#detail-save')?.addEventListener('click', () => void saveFields());
      bodyEl.querySelector('#detail-delete')?.addEventListener('click', () => void deleteWholeQuestion());
      bodyEl.querySelector('#detail-main-pick')?.addEventListener('click', async () => {
        const picked = await pickTreePath(tree.nodes, { mode: 'single', selected: pendingMain, title: '选择主分类' });
        if (!picked) return;
        pendingMain = picked;
        pendingAux = pendingAux.filter((t) => pathKeyOf(t) !== pathKeyOf(picked));
        markDirty();
        renderDetail();
      });
      bodyEl.querySelector('#detail-aux-pick')?.addEventListener('click', async () => {
        const picked = await pickTreePath(tree.nodes, { mode: 'multi', selected: pendingAux, title: '选择辅助标签' });
        if (!picked) return;
        pendingAux = picked.filter((t) => pathKeyOf(t) !== pathKeyOf(pendingMain));
        markDirty();
        renderDetail();
      });
      bodyEl.querySelectorAll('[data-detail-remove-aux]').forEach((b) => b.addEventListener('click', () => {
        pendingAux.splice(Number(b.dataset.detailRemoveAux), 1);
        markDirty();
        renderDetail();
      }));
      bodyEl.querySelector('[data-preview-main]')?.addEventListener('click', () => { if (detail.images.length) openLightbox(detail.images, 0); });
      bodyEl.querySelectorAll('[data-preview-index]').forEach((b) => b.addEventListener('click', () => openLightbox(detail.images, Number(b.dataset.previewIndex))));
      bodyEl.querySelectorAll('[data-delete-image]').forEach((b) => b.addEventListener('click', () => void deleteImage(b.dataset.deleteImage)));
      const addInput = bodyEl.querySelector('#detail-add-images');
      addInput?.addEventListener('change', async () => {
        const files = Array.from(addInput.files || []);
        addInput.value = '';
        await addImages(files);
      });
      bodyEl.querySelector('#detail-undo')?.addEventListener('click', () => void undoLatestWeight());
    }

    // Keep latest detail when the server rejects an out-of-date update because a category was changed elsewhere.
    renderDetail();
  });
}

/* ---------- more / data & safety ---------- */
function exportResultHtml(info) {
  return `<div class="inline-success"><strong>完整数据包已生成（包含个人笔记）</strong>：${esc(info.relativePath || info.fileName)}（${formatBytes(info.size)}）<div style="margin-top:7px"><button class="btn btn-ghost btn-sm" type="button" data-download-export="${esc(info.fileName)}">${icon('download', 14)}下载到别处</button></div></div>`;
}

function bindDownloadButtons(root = mainEl) {
  root.querySelectorAll('[data-download-export]').forEach((b) => b.addEventListener('click', () => void downloadExport(b.dataset.downloadExport)));
}

async function downloadExport(fileName) {
  try {
    const blob = await apiBlob(`/api/packages/exports/${encodeURIComponent(fileName)}`);
    downloadBlob(blob, fileName);
  } catch (err) { errToast(err); }
}

async function exportPackageFlow() {
  try {
    const info = await withBusy('正在打包完整数据包（包含个人笔记，不含 API 密钥）……', () => api('/api/packages/export', { method: 'POST' }));
    state.more.lastExport = info;
    toast('完整数据包已生成并保存在 exports 文件夹里；其中包含你的个人笔记（文字和图片）。', 'success', 4800);
    const resultEl = document.getElementById('export-result');
    if (resultEl) { resultEl.innerHTML = exportResultHtml(info); bindDownloadButtons(resultEl); }
  } catch (err) { errToast(err); }
}

async function analyzeImportFile(file) {
  if (!file) return;
  if (!/\.zip$/i.test(file.name || '')) { toast('请选择本程序导出的 .zip 完整数据包。', 'info'); return; }
  if (file.size > 1024 * 1024 * 1024) { toast('数据包超过 1 GB 上限，无法导入。', 'error'); return; }
  let data;
  try {
    busyStart('正在校验数据包（不会改动现有数据）……');
    data = await api('/api/packages/import/analyze', { method: 'POST', raw: file });
  } catch (err) {
    busyEnd();
    errToast(err);
    return;
  }
  busyEnd();
  openImportPreview(data.token, data.preview);
}

function openImportPreview(token, preview) {
  const subjectRows = (preview.subjects || []).map((s) => `<div class="backup-row"><div class="backup-info"><div class="backup-title">${esc(s.name)}</div><div class="backup-meta">${s.questions} 道题 · ${s.notes ?? 0} 条笔记 · ${s.images} 张题目图片 · ${s.noteImages ?? 0} 张笔记图片 · ${s.completions} 条完成记录</div></div></div>`).join('');
  let committed = false;
  const modal = openModal({
    title: '导入完整数据包（整包替换）',
    size: 'md',
    dismissible: true,
    onClose: () => {
      if (!committed) api('/api/packages/import/cancel', { method: 'POST', body: { token } }).catch(() => {});
    },
    body: `<div class="confirm-body"><div class="confirm-icon warn">${icon('alertTriangle', 23)}</div><div>
        <p class="confirm-message">导入会用数据包替换当前全部数据，不做合并。</p>
        <p class="confirm-detail">当前所有科目、题目、笔记、图片、权重、反馈和报告都会被替换；导入前会自动把当前全部数据另存为安全快照，当前 API 密钥不会被这个包覆盖。</p>
      </div></div>
      <div class="divider"></div>
      <div class="inline-note">
        数据包导出于 ${formatDateTime(preview.exportedAt)} · 程序版本 ${esc(preview.appVersion || '未知')} · 格式版本 ${esc(String(preview.formatVersion ?? '未知'))}<br>
        共 ${preview.counts?.subjects ?? 0} 个科目、${preview.counts?.questions ?? 0} 道题、${preview.counts?.notes ?? 0} 条笔记、${preview.counts?.images ?? 0} 张题目图片、${preview.counts?.noteImages ?? 0} 张笔记图片、${preview.counts?.completions ?? 0} 条完成记录。
      </div>
      ${subjectRows ? `<div class="backup-list" style="max-height:190px">${subjectRows}</div>` : '<p class="hint" style="margin-top:10px">这个数据包是空白的（0 个科目）；导入后当前数据会被替换为空数据。</p>'}
      <label class="form-check" style="display:flex;gap:8px;align-items:flex-start;margin-top:14px;color:var(--text-2);font-size:12.5px;line-height:1.6">
        <input type="checkbox" id="import-ack" style="margin-top:3px;accent-color:var(--accent)">
        <span>我已了解：当前全部数据会被替换。请确认当前程序里没有还需要但尚未备份的内容。</span>
      </label>
      <p class="field-error" id="import-error" role="alert"></p>`,
    footer: `<button class="btn btn-ghost" type="button" id="import-cancel">取消</button><button class="btn btn-primary" type="button" id="import-confirm" disabled>${icon('box', 16)}确认替换全部数据</button>`,
  });
  const confirmBtn = modal.footEl.querySelector('#import-confirm');
  const cancelBtn = modal.footEl.querySelector('#import-cancel');
  const ack = modal.bodyEl.querySelector('#import-ack');
  const errorEl = modal.bodyEl.querySelector('#import-error');
  let submitting = false;
  ack.addEventListener('change', () => { confirmBtn.disabled = !ack.checked || submitting; });
  cancelBtn.addEventListener('click', () => modal.close('cancel'));
  confirmBtn.addEventListener('click', async () => {
    if (!ack.checked || submitting) return;
    submitting = true; confirmBtn.disabled = true; cancelBtn.disabled = true;
    errorEl.textContent = '';
    busyStart('正在保存安全快照、备份并导入……这可能需要一点时间，请不要关闭程序。');
    try {
      await api('/api/packages/import/commit', { method: 'POST', body: { token, confirm: true } });
      committed = true;
      busyEnd();
      modal.close('imported');
      toast('导入完成。当前数据已被数据包替换，导入前的数据保存在 backups/import_before 的安全快照里。', 'success', 6500);
      state.today = null; state.bank = null; state.more = { lastExport: null, health: null, reports: [], backups: [], recycle: null, loading: false };
      resetUploadDraft();
      await refreshBootstrap();
      navigate('#/today');
    } catch (err) {
      busyEnd();
      submitting = false;
      cancelBtn.disabled = false;
      confirmBtn.disabled = true;
      errorEl.textContent = `${messageOf(err)}${err.code === 'IMPORT_ROLLBACK_FAILED' ? ' 请先保留整个文件夹并查看 logs/app.log。' : ''}`;
    }
  });
}

async function restoreBackupFlow(fileName, label) {
  const ok = await openConfirm({
    title: '恢复数据库备份？',
    message: `将把当前科目数据库恢复到备份「${label || fileName}」的状态。恢复前会先自动备份当前数据库，图片目录不会被替换。`,
    detail: '恢复后，当前题库、权重历史、反馈和报告会回到这份备份的内容；图片仍保留着，图片回收站里的旧图也会继续被找到。',
    confirmLabel: '恢复这份备份', danger: false,
  });
  if (!ok) return;
  try {
    busyStart('正在恢复数据库备份……');
    await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/backups/${encodeURIComponent(fileName)}/restore`, { method: 'POST', body: { confirm: true } });
    toast('数据库已恢复。恢复前的那份数据库也自动备份了。', 'success', 4800);
    state.today = null; state.bank = null;
    await refreshBootstrap();
    await renderMore(state.activeSeq);
  } catch (err) { errToast(err); }
  finally { busyEnd(); }
}

function healthFindingHtml(f) {
  const iconName = f.level === 'error' ? 'xCircle' : f.level === 'warn' ? 'alertTriangle' : f.level === 'info' ? 'info' : 'checkCircle';
  const cls = f.level === 'error' ? 'finding-error' : f.level === 'warn' ? 'finding-warn' : f.level === 'info' ? 'finding-info' : 'finding-ok';
  return `<div class="finding ${cls}">${icon(iconName, 15)}<span>${esc(f.message)}</span></div>`;
}

function healthHtml(h) {
  const allFindings = [...(h.global || []), ...(h.subjects || []).flatMap((s) => s.findings || [])];
  const summaryIcon = h.ok ? 'shield' : 'alertTriangle';
  const summaryClass = h.ok ? 'finding-ok' : 'finding-error';
  let html = `<div class="health-summary ${summaryClass}">${icon(summaryIcon, 18)}<span>${h.ok ? '没有发现错误' : '发现了需要处理的问题'} · 检查于 ${formatDateTime(h.checkedAt)} · ${h.summary?.errors ?? 0} 个错误 · ${h.summary?.warnings ?? 0} 个警告</span></div>`;
  if (h.global?.length) html += `<div class="health-global">${h.global.map(healthFindingHtml).join('')}</div>`;
  for (const s of h.subjects || []) {
    html += `<div class="health-subject"><div class="health-subject-title">${icon('folder', 15)}${esc(s.name)} ${s.ok ? '<span class="pill pill-green">无错误</span>' : '<span class="pill pill-danger">有错误</span>'}</div>${s.findings?.length ? s.findings.map(healthFindingHtml).join('') : '<div class="finding finding-ok">' + icon('checkCircle', 15) + '<span>未发现问题。</span></div>'}</div>`;
  }
  if (!allFindings.length) html += '<div class="inline-success">数据库、权重范围、图片、备份和知识点树检查都通过了。</div>';
  return html;
}

async function runHealthFlow() {
  try {
    const h = await withBusy('正在运行健康检查……', () => api('/api/health'));
    state.more.health = h;
    const el = document.getElementById('health-result');
    if (el) el.innerHTML = healthHtml(h);
  } catch (err) { errToast(err); }
}

async function clearRecycleFlow() {
  const info = state.more.recycle;
  const ok = await openConfirm({
    title: '清空图片回收站？',
    message: `将永久删除回收站里的 ${info?.count ?? 0} 张图片（${formatBytes(info?.size || 0)}），不可撤销。`,
    detail: '注意：自动备份只备份数据库，不复制图片。清空后，引用了这些图片的旧数据库备份仍可恢复记录，但图片会缺失。通常只有确认不再需要这些旧图时才清空。',
    confirmLabel: '确认永久清空', cancelLabel: '取消', danger: true,
  });
  if (!ok) return;
  try {
    busyStart('正在清空图片回收站……');
    await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/recycle/clear`, { method: 'POST', body: { confirm: true } });
    toast('图片回收站已清空。', 'success');
    await renderMore(state.activeSeq);
  } catch (err) { errToast(err); }
  finally { busyEnd(); }
}

async function renderMore(seq) {
  mainEl.innerHTML = `<section class="page"><header class="page-header"><div class="page-header-main"><h1 class="page-title">更多</h1><p class="page-subtitle">月报、完整数据包、备份恢复、健康检查与图片回收站</p></div></header>
    <div class="page"><div class="boot-loading" style="min-height:240px"><div class="spinner"></div><p>正在读取数据与安全信息……</p></div></div></section>`;
  if (!state.subjectId) {
    // Global data tools still work without a subject.
    state.more.reports = []; state.more.backups = []; state.more.recycle = { count: 0, size: 0 };
  } else {
    try {
      const sid = encodeURIComponent(state.subjectId);
      const [reportsRes, backupsRes, recycleRes] = await Promise.all([
        api(`/api/subjects/${sid}/reports`),
        api(`/api/subjects/${sid}/backups`),
        api(`/api/subjects/${sid}/recycle`),
      ]);
      if (seq !== state.activeSeq) return;
      state.more.reports = reportsRes.reports || [];
      state.more.backups = backupsRes.backups || [];
      state.more.recycle = recycleRes || { count: 0, size: 0 };
    } catch (err) {
      if (seq !== state.activeSeq) return;
      mainEl.innerHTML = `<section class="page"><div class="card"><div class="empty-state"><div class="empty-icon">${icon('alertTriangle', 26)}</div><div class="empty-title">更多信息读取失败</div><p class="empty-text">${esc(messageOf(err))}</p><div class="empty-actions"><button class="btn btn-primary" type="button" id="more-retry">重试</button><a class="btn btn-ghost" href="#/settings">去设置</a></div></div></div></section>`;
      mainEl.querySelector('#more-retry')?.addEventListener('click', () => void renderMore(seq));
      return;
    }
  }
  if (seq !== state.activeSeq) return;
  const subject = currentSubject();
  const m = state.more;
  const reportsHtml = m.reports.length
    ? `<div class="report-list">${m.reports.map((r) => `<button class="report-row" type="button" data-report-month="${esc(r.month)}">
        <span class="report-row-icon">${icon('fileText', 18)}</span>
        <span class="report-row-main"><span class="report-row-title">${formatMonthKey(r.month)}</span><span class="report-row-sub">生成于 ${formatDateTime(r.generatedAt)} · ${r.aiStatus === 'ok' ? 'AI 总结已生成' : r.aiStatus === 'failed' ? 'AI 总结失败' : r.aiStatus === 'skipped' ? '仅本地统计（未调用 AI）' : '仅本地统计（未配置 AI）'}</span></span>
        <span class="report-row-action">${icon('chevronRight', 18)}</span></button>`).join('')}</div>`
    : `<div class="empty-state" style="padding:24px 12px"><div class="empty-icon">${icon('fileText', 24)}</div><div class="empty-title">还没有月报</div><p class="empty-text">月报会在每月最后一天在今日页顶部提示生成；如果最后一天没打开，之后第一次打开会补问上月。生成后可以在「更多」里随时回看。</p></div>`;
  const backupRows = m.backups.map((b) => `<div class="backup-row">
      <div class="backup-info"><div class="backup-title">${formatDateTime(b.createdAt)} · ${esc(b.kindLabel)}</div><div class="backup-meta">${formatBytes(b.size)} · ${esc(b.fileName)}</div></div>
      <div class="backup-actions"><button class="btn btn-ghost btn-sm" type="button" data-restore-backup="${esc(b.fileName)}" data-backup-label="${esc(`${formatDateTime(b.createdAt)} · ${b.kindLabel}`)}">${icon('undo', 14)}恢复</button></div>
    </div>`).join('');
  const backupsHtml = state.subjectId
    ? (backupRows ? `<div class="backup-list">${backupRows}</div><p class="hint" style="margin-top:9px">自动备份在每次数据库改动前生成，默认保留最近 ${state.settings.backup_keep} 份；只备份数据库，不重复备份图片。</p>` : '<p class="hint">这个科目还没有自动备份。下一次数据库改动前会自动生成第一份。</p>')
    : '<p class="hint">先新建科目；自动备份会按科目保存。</p>';
  const recycle = m.recycle || { count: 0, size: 0 };
  const recycleHtml = state.subjectId
    ? `<div class="recycle-box"><div><div class="setting-row-title">当前科目图片回收站</div><div class="setting-row-sub">${recycle.count} 张图片 · ${formatBytes(recycle.size)}</div></div><button class="btn btn-ghost btn-sm" type="button" id="clear-recycle" ${recycle.count ? '' : 'disabled'}>${icon('trash', 14)}清空回收站</button></div><p class="hint" style="margin-top:9px">删除的题目或图片文件会先到这里；只有你手动清空时才真正删除。自动备份只有数据库，旧备份要找回图片时需要回收站里还留着文件。</p>`
    : `<p class="hint">当前没有科目；回收站是每个科目独立的。</p>`;
  mainEl.innerHTML = `<section class="page">
    <header class="page-header"><div class="page-header-main"><h1 class="page-title">更多</h1><p class="page-subtitle">${subject ? `当前科目：${esc(subject.name)}` : '当前还没有科目'} · 数据只保存在本项目文件夹内</p></div></header>
    <div class="more-grid">
      <section class="card more-section span-2">
        <div class="card-head"><div><h2 class="card-title">往期月报</h2><p class="card-sub">${subject ? `「${esc(subject.name)}」已经生成的月报` : '生成过的月报会按科目保存在本地'}</p></div></div>
        ${reportsHtml}
      </section>
      <section class="card more-section more-data-card">
        <div class="card-head"><div><h2 class="card-title">完整数据包</h2><p class="card-sub">包含个人笔记（文字和图片）；不含 API 密钥、日志、运行环境</p></div></div>
        <div class="data-actions">
          <button class="btn btn-primary" type="button" id="export-package">${icon('download', 16)}导出完整数据包</button>
          <button class="btn btn-ghost" type="button" id="import-package">${icon('box', 16)}导入完整数据包</button>
          <input type="file" id="import-file" accept=".zip,application/zip" hidden>
        </div>
        <div id="export-result" style="margin-top:11px">${m.lastExport ? exportResultHtml(m.lastExport) : ''}</div>
        <p class="hint">导出包用于备份、换电脑或迁移，里面会带上你的全部笔记和笔记图片，请妥善保管。导入是整包替换、不做合并；会先校验并预览，再自动另存当前数据的安全快照。当前 API 密钥不会被导入包覆盖。</p>
      </section>
      <section class="card more-section more-data-card">
        <div class="card-head"><div><h2 class="card-title">图片回收站</h2><p class="card-sub">手动清空才会永久删除</p></div></div>
        ${recycleHtml}
      </section>
      <section class="card more-section span-2">
        <div class="card-head"><div><h2 class="card-title">自动备份与恢复</h2><p class="card-sub">${subject ? `当前科目：${esc(subject.name)} · 保留最近 ${state.settings.backup_keep} 份` : '按科目独立保存'}</p></div></div>
        ${backupsHtml}
      </section>
      <section class="card more-section span-2">
        <div class="card-head"><div><h2 class="card-title">健康检查</h2><p class="card-sub">检查错题系统是否存在异常</p></div><button class="btn btn-ghost" type="button" id="run-health">${icon('shield', 16)}运行健康检查</button></div>
        <div class="health-intro">
          <p class="health-intro-lead">它会检查：</p>
          <ul class="health-intro-list">
            <li><strong>基础目录</strong>：存放数据、科目、备份、导出包和日志的文件夹是否存在，能否正常读写；全局设置能否读取。</li>
            <li><strong>每个科目</strong>：科目文件夹与元数据是否完整，知识点树文件能否正常解析。</li>
            <li><strong>数据库</strong>：数据库文件能否打开、是否完整，数据库格式版本是否正常。</li>
            <li><strong>权重是否合法</strong>：题目权重是否都在 0.5～10.0 之间；权重历史和反馈记录里的权重值是否异常。</li>
            <li><strong>图片文件</strong>：题目记录的图片文件是否还在原位置，回收站里是否还能找到对应文件；图片目录里是否有多余且未被任何题目引用的文件；回收站的文件和索引是否对应。</li>
            <li><strong>分类是否有效</strong>：题目的主分类是否还在当前知识点树中；辅助标签是否还能匹配到对应节点。</li>
            <li><strong>月报数据</strong>：已保存的月报统计快照是否损坏。</li>
            <li><strong>备份</strong>：现有自动备份能否用于恢复，数量是否超过保留设置</li>
          </ul>
          <p class="health-intro-foot">发现异常时会指出具体科目和对象</p>
        </div>
        <div id="health-result">${m.health ? healthHtml(m.health) : ''}</div>
      </section>
    </div>
  </section>`;
  mainEl.scrollTop = 0;
  bindDownloadButtons();
  mainEl.querySelectorAll('[data-report-month]').forEach((b) => b.addEventListener('click', () => navigate(`#/report/${encodeURIComponent(b.dataset.reportMonth)}`)));
  document.getElementById('export-package')?.addEventListener('click', () => void exportPackageFlow());
  const importInput = document.getElementById('import-file');
  document.getElementById('import-package')?.addEventListener('click', () => importInput?.click());
  importInput?.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (file) await analyzeImportFile(file);
  });
  mainEl.querySelectorAll('[data-restore-backup]').forEach((b) => b.addEventListener('click', () => void restoreBackupFlow(b.dataset.restoreBackup, b.dataset.backupLabel)));
  document.getElementById('clear-recycle')?.addEventListener('click', () => void clearRecycleFlow());
  document.getElementById('run-health')?.addEventListener('click', () => void runHealthFlow());
}

/* ---------- settings ---------- */
function keyBoxHtml() {
  const ai = state.settings.ai;
  const editing = state.settingsUi.keyEditing || !ai.configured;
  if (editing) {
    const show = Boolean(state.settingsUi.showKey);
    return `<div class="key-box">
      <div class="key-hint">${ai.configured ? `当前已保存密钥：<code>${esc(ai.hint)}</code>` : '还没有保存 API 密钥。'}</div>
      <div class="input-with-btn" style="margin-top:9px">
        <input class="form-input" id="api-key-input" type="${show ? 'text' : 'password'}" placeholder="粘贴你的 DeepSeek API 密钥" autocomplete="off" spellcheck="false" maxlength="512">
        <button class="icon-btn" type="button" id="api-key-eye" title="${show ? '隐藏输入的密钥' : '显示输入的密钥'}" aria-label="${show ? '隐藏输入的密钥' : '显示输入的密钥'}">${icon(show ? 'eyeOff' : 'eye', 18)}</button>
      </div>
      <div class="key-actions">
        <button class="btn btn-primary btn-sm" type="button" id="api-key-save">${ai.configured ? '保存新密钥' : '保存密钥'}</button>
        ${ai.configured ? '<button class="btn btn-ghost btn-sm" type="button" id="api-key-cancel">取消</button>' : ''}
      </div>
      <p class="field-hint">密钥只保存在本机的 data\\secrets.json，并限制为当前 Windows 用户可读写；不写入页面、浏览器存储、日志、导出包，也不会回显完整内容。</p>
      <p class="field-error" id="key-error" role="alert"></p>
    </div>`;
  }
  return `<div class="key-box">
    <div class="key-hint"><span class="pill pill-green"><span class="badge-dot"></span>已配置</span><code>${esc(ai.hint)}</code></div>
    <div class="key-actions">
      <button class="btn btn-ghost btn-sm" type="button" id="api-key-edit">${icon('key', 14)}更换密钥</button>
      <button class="btn btn-danger btn-sm" type="button" id="api-key-delete">${icon('trash', 14)}删除密钥</button>
    </div>
    <p class="field-hint">完整密钥不会显示在页面里。导出完整数据包、分享给别人的程序包都不会包含它。</p>
  </div>`;
}

function priceInputHtml(id, value, label) {
  return `<div class="price-field"><label for="${id}">${esc(label)}</label><input class="form-input" id="${id}" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(String(value))}"></div>`;
}

function settingsHtml() {
  const subject = currentSubject();
  const ai = state.settings.ai;
  const p = ai.prices;
  const priceInfo = state.boot.priceInfo;
  const officialNames = Object.keys(priceInfo.official || {});
  const themeChoices = ['dark', 'light'].map((theme) => {
    const label = theme === 'dark' ? '深色' : '浅色';
    return `<button class="theme-choice ${state.settings.theme === theme ? 'active' : ''}" type="button" data-theme-choice="${theme}">
      <span class="theme-swatch theme-swatch-${theme}"><span class="theme-swatch-side"></span><span class="theme-swatch-main"><i></i><i></i><i></i></span></span>
      <span class="theme-choice-text"><span>${label}</span><small>${theme === 'dark' ? '默认，中性深灰' : '白底、适合亮环境'}</small></span>
    </button>`;
  }).join('');
  const spendText = Number(ai.spentCny || 0).toFixed(4);
  const limitText = Number(ai.limitCny ?? 0).toFixed(2);
  const countdown = state.settings.countdown || null;
  const countdownInfo = countdown ? countdownStatus(countdown) : null;
  const countdownState = countdownStatusText(countdownInfo);
  const subjectCard = subject ? `<section class="card settings-card">
      <div class="card-head"><div><h2 class="card-title">当前科目</h2><p class="card-sub">「${esc(subject.name)}」的设置；只影响这个科目</p></div></div>
      <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">科目名称</div><div class="setting-row-sub">没有题目时也可以导入新的知识点树；改名不会移动文件夹，数据不受影响。</div></div>
        <div class="setting-row-action"><input class="form-input" id="settings-subject-name" type="text" maxlength="60" value="${esc(subject.name)}"><button class="btn btn-ghost btn-sm" type="button" id="settings-save-name" title="保存科目名称" aria-label="保存科目名称">保存</button></div></div>
      <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">每日题量</div><div class="setting-row-sub">默认 5 道；设成 1～20 都可以。新上传的题当天仍不抽。</div></div>
        <div class="setting-row-action"><input class="form-input" id="settings-daily-target" type="number" min="1" max="20" step="1" value="${subject.dailyTarget}"><button class="btn btn-ghost btn-sm" type="button" id="settings-save-target" title="保存每日题量" aria-label="保存每日题量">保存</button></div></div>
      <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">隔离期</div><div class="setting-row-sub">完成后隔离 N 天，第 N+1 天起可再抽。默认 3 天（周一完成，最早周五）；设为 0 则次日可再抽。可设 0～30 天，保存后立即生效。</div></div>
        <div class="setting-row-action"><input class="form-input" id="settings-isolation-days" type="number" min="0" max="30" step="1" inputmode="numeric" value="${esc(String(subject.isolationDays ?? 3))}" aria-label="隔离期天数"><span class="input-addon">天</span><button class="btn btn-ghost btn-sm" type="button" id="settings-save-isolation" title="保存隔离期" aria-label="保存隔离期">保存</button></div></div>
      <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">知识点树</div><div class="setting-row-sub">${subject.questionCount > 0 ? `已有 ${subject.questionCount} 道题：只能追加新节点，不能删除、改名、移动或重排已有节点。` : '当前没有题目，可以整体替换知识点树。'}</div></div>
        <div class="setting-row-action"><button class="btn btn-ghost btn-sm" type="button" id="settings-import-tree">${icon('upload', 14)}导入 / 追加</button><button class="btn btn-ghost btn-sm" type="button" id="settings-export-tree">${icon('download', 14)}导出 Markdown</button></div></div>
      <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">删除科目</div><div class="setting-row-sub">会输入科目名称确认；整个科目文件夹移到项目内的本地回收站 backups/deleted_subjects/，不会立即永久删除。</div></div>
        <div class="setting-row-action"><button class="btn btn-danger btn-sm" type="button" id="settings-delete-subject">${icon('trash', 14)}删除科目</button></div></div>
    </section>` : '<section class="card settings-card"><div class="card-head"><div><h2 class="card-title">当前科目</h2><p class="card-sub">还没有科目。请点左侧栏「科目」旁的 ＋ 新建科目并导入知识点树。</p></div></div></section>';
  return `<section class="page">
    <header class="page-header"><div class="page-header-main"><h1 class="page-title">设置</h1><p class="page-subtitle">外观、倒数日、模型与 API、费用提醒、备份和个人数据</p></div></header>
    <div class="settings-layout">
      <section class="card settings-card">
        <div class="card-head"><div><h2 class="card-title">外观主题</h2><p class="card-sub">全局共用，切换后立即生效；不会改动任何数据</p></div></div>
        <div class="theme-choices">${themeChoices}</div>
      </section>
      <section class="card settings-card">
        <div class="card-head"><div><h2 class="card-title">倒数日</h2><p class="card-sub">只能设置一个，显示在左侧栏底部；日期按电脑本地日期计算</p></div></div>
        <div class="setting-row">
          <div class="setting-row-info">
            <div class="setting-row-title">${countdown ? esc(countdown.name) : '还没有设置倒数日'}</div>
            <div class="setting-row-sub">${countdown ? `${formatDateKey(countdown.date)} · ${esc(countdownState)}。目标日当天显示“今天”，第二天显示“已结束”。` : '设置后会显示在左侧栏底部，打开任何页面都能看到；不设置时不会占用侧栏空间。'}</div>
          </div>
          <div class="setting-row-action"><button class="btn btn-ghost btn-sm" type="button" id="settings-edit-countdown">${icon('calendar', 14)}${countdown ? '修改倒数日' : '设置倒数日'}</button></div>
        </div>
      </section>
      ${subjectCard}
      <section class="card settings-card">
        <div class="card-head"><div><h2 class="card-title">模型与 API</h2><p class="card-sub">默认使用 DeepSeek 官方 API；模型、地址和单价可改，方便以后换服务商</p></div></div>
        <div class="form-field"><div class="form-label">DeepSeek API 密钥</div>${keyBoxHtml()}</div>
        <div class="form-row-2">
          <div class="form-field"><label class="form-label" for="ai-base-url">API 地址（Base URL）</label><input class="form-input" id="ai-base-url" type="text" spellcheck="false" value="${esc(ai.base_url)}"></div>
          <div class="form-field"><label class="form-label" for="ai-model">模型名称</label><input class="form-input" id="ai-model" type="text" list="model-options" spellcheck="false" value="${esc(ai.model)}"><datalist id="model-options">${officialNames.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist></div>
        </div>
        <p class="field-hint" style="margin-top:-7px;margin-bottom:11px">API 地址必须使用 HTTPS。换服务商时请同时确认它兼容 OpenAI 风格的聊天接口，并按新的价目填写下面单价。</p>
        <div class="section-title">模型单价（人民币元 / 百万 tokens）</div>
        <div class="price-groups">
          <div class="price-group"><div class="price-group-title">高峰时段 <small>工作日 9:00–12:00 / 14:00–18:00（北京时间）</small></div>
            <div class="price-fields">${priceInputHtml('price-peak-cache-hit', p.peak.cache_hit, '输入·缓存命中')}${priceInputHtml('price-peak-cache-miss', p.peak.cache_miss, '输入·未命中')}${priceInputHtml('price-peak-output', p.peak.output, '输出')}</div></div>
          <div class="price-group"><div class="price-group-title">空闲时段 <small>其余时间；周末全天</small></div>
            <div class="price-fields">${priceInputHtml('price-offpeak-cache-hit', p.offpeak.cache_hit, '输入·缓存命中')}${priceInputHtml('price-offpeak-cache-miss', p.offpeak.cache_miss, '输入·未命中')}${priceInputHtml('price-offpeak-output', p.offpeak.output, '输出')}</div></div>
        </div>
        <div class="form-field" style="margin-top:13px">
          <label class="form-label" for="ai-monthly-limit">每月费用提醒线（元）<span class="optional">默认 10 元，不是硬停</span></label>
          <div class="input-row"><input class="form-input" id="ai-monthly-limit" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(String(ai.monthly_limit_cny))}"><span class="input-addon">元 / 月</span></div>
        </div>
        <div class="api-usage"><strong>本月估算：¥${spendText}</strong><span>${ai.calls || 0} 次调用</span><span>提醒线：¥${limitText}</span><span class="faint">实际以 DeepSeek 账单为准</span></div>
        <div class="form-actions" style="justify-content:flex-start">
          <button class="btn btn-primary" type="button" id="ai-save">${icon('save', 16)}保存模型与费用设置</button>
          <button class="btn btn-ghost" type="button" id="ai-fill-official">填入官方参考价</button>
          <button class="btn btn-ghost" type="button" id="ai-test">${icon('link', 15)}测试连接</button>
        </div>
        <div id="ai-test-result" style="margin-top:10px"></div>
        <div class="ai-note">费用按每次调用返回的缓存命中/未命中输入 token 和输出 token，乘以调用时的单价快照估算，并计入本月合计；月提醒线默认 10 元，到达后再调用 AI 会先提醒，可继续、改为不调用 AI 或取消，不是硬停。<br>官方参考价核对日期：${esc(priceInfo.checkDate)}，来源：<a class="inline-link" href="${esc(priceInfo.docUrl)}" target="_blank" rel="noopener noreferrer">DeepSeek 官方价目页</a>。高峰时段按北京时间工作日估算，程序不会自动识别中国法定节假日（节假日会按高峰价估算、略偏高）；真实费用以服务商账单为准。</div>
      </section>
      <section class="card settings-card">
        <div class="card-head"><div><h2 class="card-title">数据、备份与安全</h2><p class="card-sub">自动备份始终开启；密钥用系统权限保护</p></div></div>
        <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">自动备份保留份数</div><div class="setting-row-sub">每次数据库改动前自动备份一份，默认保留 30 份；只备份数据库，不重复备份图片。可设 5～200。</div></div>
          <div class="setting-row-action"><input class="form-input" id="settings-backup-keep" type="number" min="5" max="200" step="1" value="${state.settings.backup_keep}"><button class="btn btn-ghost btn-sm" type="button" id="settings-save-backup-keep">保存</button></div></div>
        <div class="setting-row"><div class="setting-row-info"><div class="setting-row-title">本机数据位置</div><div class="setting-row-sub">所有程序、数据、备份、日志和运行环境都在本项目的同一个根文件夹里。搬家时关闭程序后整体搬走即可，桌面快捷方式可能需要重新指向。</div></div><span class="pill">仅本机</span></div>
      </section>
      <section class="card settings-card">
        <div class="card-head"><div><h2 class="card-title">退出与关于</h2><p class="card-sub">退出后本机服务会停止；下次双击桌面快捷方式或 start.cmd 直接重新启动</p></div></div>
        <div class="about-line"><span>错题系统 v${esc(state.boot.app.version)} · 数据格式 v${esc(String(state.boot.app.formatVersion))} · 本机离线运行</span><button class="btn btn-danger" type="button" id="settings-exit">${icon('logout', 16)}退出程序</button></div>
      </section>
    </div>
  </section>`;
}

async function saveAiKeyFlow() {
  const input = document.getElementById('api-key-input');
  const errEl = document.getElementById('key-error');
  if (!input) return;
  if (errEl) errEl.textContent = '';
  const key = input.value.trim();
  if (!key) { if (errEl) errEl.textContent = '请先粘贴 API 密钥。'; input.focus(); return; }
  const btn = document.getElementById('api-key-save');
  if (btn) { btn.disabled = true; btn.textContent = '正在保存……'; }
  try {
    const res = await api('/api/settings/api-key', { method: 'POST', body: { apiKey: key } });
    state.settings = res.settings;
    state.settingsUi.keyEditing = false; state.settingsUi.showKey = false;
    await refreshBootstrap();
    toast('API 密钥已保存；页面只显示尾号。', 'success');
    await renderSettings(state.activeSeq);
  } catch (err) {
    if (errEl) errEl.textContent = messageOf(err);
    if (btn) { btn.disabled = false; btn.textContent = '保存密钥'; }
  }
}

async function saveAiConfigFlow() {
  const errEl = document.getElementById('ai-test-result');
  const keyInput = document.getElementById('api-key-input');
  if (keyInput && keyInput.value.trim()) {
    toast('API 密钥还没保存，请先点上方「保存密钥」，再保存模型设置，避免输入的密钥丢失。', 'info', 5000);
    keyInput.focus();
    return;
  }
  const getNum = (id) => Number(document.getElementById(id)?.value);
  const prices = {
    peak: { cache_hit: getNum('price-peak-cache-hit'), cache_miss: getNum('price-peak-cache-miss'), output: getNum('price-peak-output') },
    offpeak: { cache_hit: getNum('price-offpeak-cache-hit'), cache_miss: getNum('price-offpeak-cache-miss'), output: getNum('price-offpeak-output') },
  };
  const monthlyLimit = getNum('ai-monthly-limit');
  const allNumbers = [...Object.values(prices.peak), ...Object.values(prices.offpeak), monthlyLimit];
  if (allNumbers.some((n) => !Number.isFinite(n) || n < 0)) { toast('单价和每月提醒线必须是不小于 0 的数字。', 'error'); return; }
  const btn = document.getElementById('ai-save');
  if (btn) { btn.disabled = true; btn.textContent = '正在保存……'; }
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: { ai: {
      base_url: document.getElementById('ai-base-url').value.trim(),
      model: document.getElementById('ai-model').value.trim(),
      monthly_limit_cny: monthlyLimit, prices,
    } } });
    state.settings = res.settings;
    await refreshBootstrap();
    toast('模型与费用设置已保存。', 'success');
    await renderSettings(state.activeSeq);
  } catch (err) {
    toast(messageOf(err), 'error');
    if (btn) { btn.disabled = false; btn.textContent = '保存模型与费用设置'; }
  }
}

async function testAiFlow() {
  const resultEl = document.getElementById('ai-test-result');
  const btn = document.getElementById('ai-test');
  if (resultEl) resultEl.innerHTML = '<span class="hint">正在测试连接……</span>';
  const baseUrl = document.getElementById('ai-base-url')?.value.trim();
  const model = document.getElementById('ai-model')?.value.trim();
  if (baseUrl !== state.settings.ai.base_url || model !== state.settings.ai.model) {
    if (resultEl) resultEl.innerHTML = '<span class="hint">模型配置有未保存的修改，请先点「保存模型与费用设置」再测试。</span>';
    return;
  }
  const typedKey = document.getElementById('api-key-input')?.value.trim() || '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/settings/ai/test', { method: 'POST', body: typedKey ? { apiKey: typedKey } : {} });
    const r = res.result;
    if (resultEl) resultEl.innerHTML = `<div class="inline-success">${icon('checkCircle', 15)} 连接成功。${r.modelAvailable === false ? ' 但当前模型不在返回的模型列表中，请检查模型名称。' : ''}${r.models?.length ? ` 返回 ${r.models.length} 个模型。` : ''}</div>`;
  } catch (err) {
    if (resultEl) resultEl.innerHTML = `<div class="inline-error">${icon('xCircle', 15)} ${esc(messageOf(err))}</div>`;
  } finally { if (btn) btn.disabled = false; }
}

async function exportTreeFlow() {
  if (!state.subjectId) return;
  try {
    const tree = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/tree`);
    const name = `${currentSubject()?.name || '科目'}-知识点树.md`;
    downloadBlob(new Blob([tree.markdown], { type: 'text/markdown;charset=utf-8' }), name);
    toast('知识点树已导出为 Markdown。', 'success');
  } catch (err) { errToast(err); }
}

async function openTreeImportModal(subject) {
  let tree;
  try { tree = await api(`/api/subjects/${encodeURIComponent(subject.id)}/tree`); }
  catch (err) { errToast(err); return; }
  let editor = null;
  const modal = openModal({
    title: '导入知识点树',
    size: 'lg',
    dismissible: true,
    body: `<p class="picker-help">${tree.questionCount > 0 ? `已有 ${tree.questionCount} 道题：只允许追加新节点；不能删除、改名、移动或重排已有节点，否则会被拒绝并指出原因。` : '当前还没有题目，可以整体替换知识点树；导入前会先校验并在下面预览。'}</p>
      <div class="form-field">
        <div class="file-button-row"><button class="btn btn-ghost btn-sm" type="button" id="tree-import-file-btn">${icon('fileText', 15)}选择文件</button><input type="file" id="tree-import-file" accept=".md,.txt,text/plain,text/markdown" hidden><span class="hint">支持 UTF-8 的 .md / .txt；也可以直接粘贴或修改下面的文本。</span></div>
        <textarea class="form-textarea tree-textarea" id="tree-import-text" spellcheck="false">${esc(tree.markdown)}</textarea>
      </div>
      <div class="form-row"><button class="btn btn-ghost btn-sm" type="button" id="tree-import-preview">${icon('eye', 15)}预览知识点树</button><span class="hint">先预览，确认无误后再导入。</span></div>
      <div id="tree-import-preview-area" style="margin-top:10px"></div>
      <p class="field-error" id="tree-import-error" role="alert"></p>`,
    footer: `<button class="btn btn-ghost" type="button" id="tree-import-cancel">取消</button><button class="btn btn-primary" type="button" id="tree-import-submit" disabled>确认导入</button>`,
  });
  const textarea = modal.bodyEl.querySelector('#tree-import-text');
  const fileInput = modal.bodyEl.querySelector('#tree-import-file');
  const fileBtn = modal.bodyEl.querySelector('#tree-import-file-btn');
  const previewBtn = modal.bodyEl.querySelector('#tree-import-preview');
  const previewArea = modal.bodyEl.querySelector('#tree-import-preview-area');
  const errorEl = modal.bodyEl.querySelector('#tree-import-error');
  const submitBtn = modal.footEl.querySelector('#tree-import-submit');
  const cancelBtn = modal.footEl.querySelector('#tree-import-cancel');
  fileBtn.addEventListener('click', () => fileInput.click());
  editor = bindTreeEditor({ textarea, fileInput, previewBtn, previewArea, errorEl, createBtn: submitBtn });
  cancelBtn.addEventListener('click', () => modal.close('cancel'));
  submitBtn.addEventListener('click', async () => {
    if (!editor.isReady()) { errorEl.textContent = '请先点「预览知识点树」，确认解析没有错误。'; return; }
    errorEl.textContent = '';
    submitBtn.disabled = true; submitBtn.textContent = '正在导入……'; cancelBtn.disabled = true;
    try {
      await api(`/api/subjects/${encodeURIComponent(subject.id)}/tree`, { method: 'POST', body: { text: editor.getText() } });
      await refreshBootstrap();
      modal.close('imported');
      toast('知识点树已更新。', 'success');
      await renderSettings(state.activeSeq);
    } catch (err) {
      errorEl.textContent = messageOf(err);
      submitBtn.disabled = false; submitBtn.textContent = '确认导入'; cancelBtn.disabled = false;
    }
  });
}

function openDeleteSubjectModal(subject) {
  const modal = openModal({
    title: '删除科目', size: 'md', dismissible: true,
    body: `<div class="confirm-body"><div class="confirm-icon danger">${icon('alertTriangle', 22)}</div><div><p class="confirm-message">要删除科目「${esc(subject.name)}」吗？</p><p class="confirm-detail">整个科目文件夹（题目、图片、知识点树、权重和反馈历史、报告）会被移到项目内的本地回收站 backups/deleted_subjects/，不会立即永久删除。以后可以手动搬回 data/subjects/ 恢复。</p></div></div>
      <div class="form-field" style="margin-top:16px"><label class="form-label" for="delete-subject-confirm">请输入完整科目名以确认</label><input class="form-input" id="delete-subject-confirm" type="text" autocomplete="off" placeholder="${esc(subject.name)}"></div>
      <p class="field-error" id="delete-subject-error" role="alert"></p>`,
    footer: `<button class="btn btn-ghost" type="button" id="delete-subject-cancel">取消</button><button class="btn btn-danger-solid" type="button" id="delete-subject-go" disabled>${icon('trash', 16)}删除科目</button>`,
    initialFocus: '#delete-subject-confirm',
  });
  const input = modal.bodyEl.querySelector('#delete-subject-confirm');
  const errorEl = modal.bodyEl.querySelector('#delete-subject-error');
  const goBtn = modal.footEl.querySelector('#delete-subject-go');
  modal.footEl.querySelector('#delete-subject-cancel').addEventListener('click', () => modal.close('cancel'));
  input.addEventListener('input', () => { goBtn.disabled = input.value !== subject.name; errorEl.textContent = ''; });
  goBtn.addEventListener('click', async () => {
    if (input.value !== subject.name) return;
    goBtn.disabled = true; goBtn.textContent = '正在移到回收站……';
    try {
      await api(`/api/subjects/${encodeURIComponent(subject.id)}`, { method: 'DELETE', body: { confirmName: input.value } });
      modal.close('deleted');
      toast(`科目「${subject.name}」已移到 backups/deleted_subjects/ 回收站。`, 'success', 5200);
      resetUploadDraft();
      state.today = null; state.bank = null;
      state.more = { lastExport: state.more.lastExport, health: null, reports: [], backups: [], recycle: null, loading: false };
      state.subjectId = null;
      await refreshBootstrap();
      navigate('#/today');
    } catch (err) {
      errorEl.textContent = messageOf(err);
      goBtn.disabled = input.value !== subject.name; goBtn.innerHTML = `${icon('trash', 16)}删除科目`;
    }
  });
}

async function exitProgramFlow() {
  const ok = await openConfirm({
      title: '退出错题系统？', message: '退出后本机服务会停止，当前页面会断开。', detail: '你的数据已经保存在本机。下次双击桌面快捷方式或 start.cmd 可以重新启动；如果正在上传或导入，请等它完成再退出。',
    confirmLabel: '退出程序', danger: false,
  });
  if (!ok) return;
  try {
    await api('/api/shutdown', { method: 'POST' });
    openModal({
      title: '程序已退出', size: 'sm', dismissible: false,
      body: '<div class="confirm-body"><div class="confirm-icon">' + icon('logout', 22) + '</div><div><p class="confirm-message">本机服务已经停止。</p><p class="confirm-detail">现在可以关闭这个浏览器标签页了。下次双击桌面快捷方式或 start.cmd 会重新启动，题目和数据都还在。</p></div></div>',
    });
  } catch (err) { errToast(err); }
}

function openCountdownModal() {
  const countdown = state.settings?.countdown || null;
  const modal = openModal({
    title: countdown ? '修改倒数日' : '设置倒数日',
    size: 'sm',
    body: `<div class="form-field">
        <label class="form-label" for="countdown-name">名称</label>
        <input class="form-input" id="countdown-name" type="text" maxlength="30" placeholder="例如：考研初试" value="${esc(countdown?.name || '')}" autocomplete="off">
      </div>
      <div class="form-field">
        <label class="form-label" for="countdown-date">目标日期</label>
        <input class="form-input" id="countdown-date" type="date" value="${esc(countdown?.date || '')}">
      </div>
      <p class="hint">日期按电脑本地日期计算；目标日当天显示“今天”，第二天显示“已结束”。当天不计入“还有 N 天”。</p>
      <p class="field-error" id="countdown-error" role="alert"></p>`,
    footer: `${countdown ? `<button class="btn btn-danger" type="button" id="countdown-clear">${icon('trash', 14)}清除倒数日</button>` : ''}<span class="spacer"></span><button class="btn btn-ghost" type="button" data-close-countdown>取消</button><button class="btn btn-primary" type="button" id="countdown-save">${icon('save', 15)}保存</button>`,
    initialFocus: '#countdown-name',
  });
  const nameInput = modal.bodyEl.querySelector('#countdown-name');
  const dateInput = modal.bodyEl.querySelector('#countdown-date');
  const errorEl = modal.bodyEl.querySelector('#countdown-error');
  const saveBtn = modal.footEl.querySelector('#countdown-save');
  const clearBtn = modal.footEl.querySelector('#countdown-clear');
  const showError = (message) => { if (errorEl) errorEl.textContent = message || ''; };
  modal.footEl.querySelector('[data-close-countdown]')?.addEventListener('click', () => modal.close('cancel'));

  saveBtn?.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    const date = dateInput.value;
    if (!name) { showError('请填写倒数日名称。'); nameInput.focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { showError('请选择有效的目标日期。'); dateInput.focus(); return; }
    showError('');
    saveBtn.disabled = true; saveBtn.textContent = '正在保存……';
    try {
      const res = await api('/api/settings', { method: 'PATCH', body: { countdown: { name, date } } });
      state.settings = res.settings;
      modal.close('saved');
      await refreshBootstrap();
      toast('倒数日已保存。', 'success');
      if (state.view === 'settings') await renderSettings(state.activeSeq);
    } catch (err) {
      showError(messageOf(err));
      saveBtn.disabled = false; saveBtn.innerHTML = `${icon('save', 15)}保存`;
    }
  });

  clearBtn?.addEventListener('click', async () => {
    showError('');
    clearBtn.disabled = true; clearBtn.textContent = '正在清除……';
    try {
      const res = await api('/api/settings', { method: 'PATCH', body: { countdown: null } });
      state.settings = res.settings;
      modal.close('cleared');
      await refreshBootstrap();
      toast('倒数日已清除。', 'success');
      if (state.view === 'settings') await renderSettings(state.activeSeq);
    } catch (err) {
      showError(messageOf(err));
      clearBtn.disabled = false; clearBtn.innerHTML = `${icon('trash', 14)}清除倒数日`;
    }
  });
}

async function renderSettings(seq) {
  mainEl.innerHTML = settingsHtml();
  mainEl.scrollTop = 0;
  const subject = currentSubject();
  const ai = state.settings.ai;
  // theme (no full reload, so other unsaved inputs are not lost)
  mainEl.querySelectorAll('[data-theme-choice]').forEach((b) => b.addEventListener('click', async () => {
    const theme = b.dataset.themeChoice;
    if (theme === state.settings.theme || b.disabled) return;
    const themeButtons = [...mainEl.querySelectorAll('[data-theme-choice]')];
    themeButtons.forEach((btn) => { btn.disabled = true; });
    try {
      const res = await api('/api/settings', { method: 'PATCH', body: { theme } });
      state.settings = res.settings;
      applyTheme(theme);
      themeButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.themeChoice === theme));
    } catch (err) {
      errToast(err);
    } finally {
      themeButtons.forEach((btn) => { btn.disabled = false; });
    }
  }));
  // API key box
  mainEl.querySelector('#api-key-eye')?.addEventListener('click', () => {
    const input = document.getElementById('api-key-input');
    if (!input) return;
    state.settingsUi.showKey = !state.settingsUi.showKey;
    input.type = state.settingsUi.showKey ? 'text' : 'password';
    const b = document.getElementById('api-key-eye');
    if (b) { b.innerHTML = icon(state.settingsUi.showKey ? 'eyeOff' : 'eye', 18); b.title = state.settingsUi.showKey ? '隐藏输入的密钥' : '显示输入的密钥'; b.setAttribute('aria-label', b.title); }
  });
  mainEl.querySelector('#api-key-save')?.addEventListener('click', () => void saveAiKeyFlow());
  mainEl.querySelector('#api-key-edit')?.addEventListener('click', () => { state.settingsUi.keyEditing = true; state.settingsUi.showKey = false; void renderSettings(state.activeSeq); });
  mainEl.querySelector('#api-key-cancel')?.addEventListener('click', () => { state.settingsUi.keyEditing = false; state.settingsUi.showKey = false; void renderSettings(state.activeSeq); });
  mainEl.querySelector('#api-key-delete')?.addEventListener('click', async () => {
    const ok = await openConfirm({ title: '删除 API 密钥？', message: '删除后 AI 相关功能会暂停；本地抽题、上传、权重（改用手动/四档）和备份照常。以后可以重新填写。', confirmLabel: '删除密钥', danger: true });
    if (!ok) return;
    try {
      const res = await api('/api/settings/api-key', { method: 'DELETE' });
      state.settings = res.settings; state.settingsUi.keyEditing = true; state.settingsUi.showKey = false;
      await refreshBootstrap(); toast('API 密钥已删除。', 'success'); await renderSettings(state.activeSeq);
    } catch (err) { errToast(err); }
  });
  mainEl.querySelector('#ai-save')?.addEventListener('click', () => void saveAiConfigFlow());
  mainEl.querySelector('#ai-fill-official')?.addEventListener('click', () => {
    const model = document.getElementById('ai-model')?.value.trim();
    const ref = state.boot.priceInfo.official?.[model];
    if (!ref) { toast(`当前填写的模型「${model || '空'}」不是内置的官方参考模型；只有 deepseek-flash / deepseek-v4-pro 可以一键填入。`, 'info', 4200); return; }
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
    set('price-peak-cache-hit', ref.peak.cache_hit); set('price-peak-cache-miss', ref.peak.cache_miss); set('price-peak-output', ref.peak.output);
    set('price-offpeak-cache-hit', ref.offpeak.cache_hit); set('price-offpeak-cache-miss', ref.offpeak.cache_miss); set('price-offpeak-output', ref.offpeak.output);
    toast('已填入官方参考价；点击「保存模型与费用设置」后生效。', 'info', 4200);
  });
  mainEl.querySelector('#ai-test')?.addEventListener('click', () => void testAiFlow());
  mainEl.querySelector('#settings-save-name')?.addEventListener('click', async () => {
    const name = document.getElementById('settings-subject-name')?.value.trim();
    if (!name) { toast('科目名称不能为空。', 'error'); return; }
    try {
      await api(`/api/subjects/${encodeURIComponent(subject.id)}`, { method: 'PATCH', body: { name } });
      await refreshBootstrap(); toast('科目名称已保存。', 'success'); await renderSettings(state.activeSeq);
    } catch (err) { errToast(err); }
  });
  mainEl.querySelector('#settings-save-target')?.addEventListener('click', async () => {
    const val = Number(document.getElementById('settings-daily-target')?.value);
    if (!Number.isInteger(val) || val < 1 || val > 20) { toast('每日题量必须是 1～20 的整数。', 'error'); return; }
    try {
      await api(`/api/subjects/${encodeURIComponent(subject.id)}`, { method: 'PATCH', body: { daily_target: val } });
      await refreshBootstrap(); toast('每日题量已保存。', 'success'); await renderSettings(state.activeSeq);
    } catch (err) { errToast(err); }
  });
  mainEl.querySelector('#settings-save-isolation')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const raw = document.getElementById('settings-isolation-days')?.value.trim() ?? '';
    const val = raw === '' ? NaN : Number(raw);
    if (!Number.isInteger(val) || val < 0 || val > 30) { toast('隔离期必须是 0～30 的整数。', 'error'); return; }
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await api(`/api/subjects/${encodeURIComponent(subject.id)}`, { method: 'PATCH', body: { isolation_days: val } });
      await refreshBootstrap();
      toast('隔离期已保存，新的规则立即生效。', 'success');
      await renderSettings(state.activeSeq);
    } catch (err) { errToast(err); btn.disabled = false; }
  });
  mainEl.querySelector('#settings-edit-countdown')?.addEventListener('click', () => openCountdownModal());
  mainEl.querySelector('#settings-import-tree')?.addEventListener('click', () => void openTreeImportModal(subject));
  mainEl.querySelector('#settings-export-tree')?.addEventListener('click', () => void exportTreeFlow());
  mainEl.querySelector('#settings-delete-subject')?.addEventListener('click', () => openDeleteSubjectModal(subject));
  mainEl.querySelector('#settings-save-backup-keep')?.addEventListener('click', async () => {
    const n = Number(document.getElementById('settings-backup-keep')?.value);
    if (!Number.isInteger(n) || n < 5 || n > 200) { toast('备份保留份数必须是 5～200 的整数。', 'error'); return; }
    try {
      const res = await api('/api/settings', { method: 'PATCH', body: { backup_keep: n } });
      state.settings = res.settings; await refreshBootstrap(); toast('备份保留份数已保存。', 'success'); await renderSettings(state.activeSeq);
    } catch (err) { errToast(err); }
  });
  mainEl.querySelector('#settings-exit')?.addEventListener('click', () => void exitProgramFlow());
}

/* ---------- report view ---------- */
function hasNumberValue(value) {
  return value !== null && value !== undefined && Number.isFinite(Number(value));
}
function roundedNumber(value, digits = 2) {
  if (!hasNumberValue(value)) return null;
  const n = Number(value);
  const factor = 10 ** digits;
  // Half away from zero so a weight delta of +0.245 becomes a -0.25 mastery
  // change, rather than showing -0.24 because JS rounds -0.5 toward +∞.
  const rounded = Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}
function signedText(value, digits = 2) {
  const n = roundedNumber(value, digits);
  if (n === null) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
}
function masteryChange(avgDeltaWeight) {
  if (!hasNumberValue(avgDeltaWeight)) {
    return { hasData: false, value: null, className: 'steady', tag: '基本持平', phrase: '暂无数据', signed: '—' };
  }
  // The stored metric is the raw weight delta. The chart intentionally plots
  // the inverse: up means more familiar, down means more attention needed.
  const value = roundedNumber(-Number(avgDeltaWeight), 2);
  if (value > 0) return { hasData: true, value, className: 'better', tag: '更熟练', phrase: `掌握提升 ${value.toFixed(2)}`, signed: signedText(value, 2) };
  if (value < 0) return { hasData: true, value, className: 'worse', tag: '更需要关注', phrase: `掌握退步 ${Math.abs(value).toFixed(2)}`, signed: signedText(value, 2) };
  return { hasData: true, value: 0, className: 'steady', tag: '基本持平', phrase: '基本持平', signed: '0.00' };
}

function masterySummaryHtml(mastery) {
  const count = Number(mastery.feedback_count) || 0;
  const info = masteryChange(mastery.avg_delta_weight);
  if (!count || !info.hasData) return '';
  let detail = '';
  if (hasNumberValue(mastery.avg_old_weight) && hasNumberValue(mastery.avg_new_weight)) {
    detail = `对应平均权重 ${Number(mastery.avg_old_weight).toFixed(2)} → ${Number(mastery.avg_new_weight).toFixed(2)}`;
    const rawDelta = roundedNumber(mastery.avg_delta_weight, 2);
    if (rawDelta === 0) {
      detail += '（基本持平）';
    } else {
      const weightDirection = rawDelta > 0 ? '上升' : '下降';
      const pct = hasNumberValue(mastery.relative_change_pct) ? `，约 ${signedText(mastery.relative_change_pct, 1)}%` : '';
      detail += `（${weightDirection} ${Math.abs(rawDelta).toFixed(2)}${pct}）`;
    }
    detail += `· ${count} 条反馈`;
  } else {
    detail = `${count} 条反馈`;
  }
  let counts = '';
  if ([mastery.improved_count, mastery.unchanged_count, mastery.worsened_count].every(hasNumberValue)) {
    counts = `<div class="mastery-counts" aria-label="按反馈条数统计的掌握变化">
      <span class="mastery-count better"><strong>${Number(mastery.improved_count)}</strong> 更熟了</span>
      <span class="mastery-count-sep" aria-hidden="true">/</span>
      <span class="mastery-count steady"><strong>${Number(mastery.unchanged_count)}</strong> 没变化</span>
      <span class="mastery-count-sep" aria-hidden="true">/</span>
      <span class="mastery-count worse"><strong>${Number(mastery.worsened_count)}</strong> 更需关注</span>
    </div>`;
  }
  return `<div class="mastery-summary">
    <div class="mastery-summary-main">
      <div class="mastery-summary-kicker">本月掌握变化</div>
      <div class="mastery-summary-score"><strong class="mastery-summary-value ${info.className}">${esc(info.signed)}</strong><span class="mastery-summary-tag ${info.className}">${esc(info.tag)}</span></div>
    </div>
    <div class="mastery-summary-side">
      <div class="mastery-summary-detail">${esc(detail)}</div>
      ${counts}
    </div>
  </div>`;
}

function renderGreenDots(snapshot) {
  const days = snapshot.completion?.daily_completions || [];
  if (!days.length) return '<div class="trend-empty">这个月还没有完成记录。</div>';
  const [y, m] = snapshot.month.split('-').map(Number);
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); // 0=Sun ... 6=Sat
  const offset = (firstDow + 6) % 7; // Monday-first
  const weeks = Math.ceil((offset + days.length) / 7);
  let cells = '';
  for (let slot = 0; slot < weeks * 7; slot += 1) {
    const idx = slot - offset;
    if (idx < 0 || idx >= days.length) { cells += '<span class="dot-cell" aria-hidden="true"></span>'; continue; }
    const day = days[idx];
    const count = Number(day.count) || 0;
    const level = count <= 0 ? 0 : count <= 4 ? count : count === 5 ? 5 : count >= 10 ? 10 : count;
    const label = `${formatDateKey(day.date)}：完成 ${count} 道`;
    cells += `<span class="dot g${level}" title="${esc(label)}" aria-label="${esc(label)}" role="img"></span>`;
  }
  const weekLabels = ['一', '二', '三', '四', '五', '六', '日'].map((t) => `<span>${t}</span>`).join('');
  return `<div class="dots-calendar">
    <div class="dots-weekdays" aria-hidden="true">${weekLabels}</div>
    <div class="dots-grid">${cells}</div>
  </div>`;
}

function monthKeysInclusive(first, last) {
  const start = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(first || ''));
  const end = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(last || ''));
  if (!start || !end) return [];
  let year = Number(start[1]);
  let month = Number(start[2]);
  const endYear = Number(end[1]);
  const endMonth = Number(end[2]);
  const months = [];
  while ((year < endYear || (year === endYear && month <= endMonth)) && months.length < 1200) {
    months.push(`${year}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
  return months;
}

function monthlyTrendSeries(mastery, reportMonth) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(reportMonth || ''))) return [];
  const byMonth = new Map();
  for (const item of Array.isArray(mastery?.monthly) ? mastery.monthly : []) {
    const key = String(item?.month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key) || key > reportMonth) continue;
    const info = masteryChange(item.avg_delta_weight);
    if (!info.hasData) continue;
    byMonth.set(key, { feedback_count: Number(item.feedback_count) || 0, info });
  }
  // Reports saved before monthly history existed only have this month's
  // aggregate. Show that single point rather than an empty chart.
  if (!byMonth.size) {
    const info = masteryChange(mastery?.avg_delta_weight);
    if (info.hasData && Number(mastery?.feedback_count) > 0) {
      byMonth.set(reportMonth, { feedback_count: Number(mastery.feedback_count) || 0, info });
    }
  }
  if (!byMonth.size) return [];
  const firstMonth = [...byMonth.keys()].sort()[0];
  return monthKeysInclusive(firstMonth, reportMonth).map((month) => ({
    month,
    ...(byMonth.get(month) || { feedback_count: 0, info: null }),
  }));
}

function renderMonthlyTrendChart(mastery, reportMonth, availableWidth) {
  const months = monthlyTrendSeries(mastery, reportMonth);
  if (!months.length) return '<div class="trend-empty">还没有可展示的月度反馈数据。</div>';
  const H = 282, Y_AXIS_W = 52, plotLeft = 26, plotRight = 26, top = 30, bottom = 50;
  const minSpacing = 74;
  const available = hasNumberValue(availableWidth) && Number(availableWidth) > 0 ? Math.floor(Number(availableWidth)) : 720;
  const plotViewport = Math.max(0, available - Y_AXIS_W);
  const needed = plotLeft + plotRight + Math.max(0, months.length - 1) * minSpacing;
  const W = Math.max(180, plotViewport, needed);
  const plotW = W - plotLeft - plotRight;
  const plotH = H - top - bottom;
  const xOf = (index) => (months.length === 1 ? plotLeft + plotW / 2 : plotLeft + (index * plotW) / (months.length - 1));
  const values = months.filter((m) => m.info).map((m) => m.info.value);
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  if (hi - lo < 0.2) {
    const extra = (0.2 - (hi - lo)) / 2;
    lo -= extra;
    hi += extra;
  }
  const roughStep = (hi - lo) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const normalized = roughStep / magnitude;
  const niceNormalized = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  const step = niceNormalized * magnitude;
  const yMin = Math.floor((lo + 1e-9) / step) * step;
  const yMax = Math.ceil((hi - 1e-9) / step) * step;
  const tickCount = Math.round((yMax - yMin) / step);
  const yOf = (value) => top + ((yMax - value) / (yMax - yMin)) * plotH;
  const classOf = (value) => (value > 0 ? 'better' : value < 0 ? 'worse' : 'steady');
  const line = (x1, y1, x2, y2, cls) => `<line class="${cls}" x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}"></line>`;
  const dataLine = (x1, y1, x2, y2, cls) => line(x1, y1, x2, y2, `monthly-line ${cls}`);

  let grid = '';
  let yAxis = '';
  for (let i = 0; i <= tickCount; i += 1) {
    const tick = roundedNumber(yMin + i * step, 4);
    const y = yOf(tick);
    const isZero = Math.abs(tick) < 1e-9;
    if (!isZero) grid += line(plotLeft, y, W - plotRight, y, 'monthly-grid-line');
    yAxis += `<text class="monthly-axis-label${isZero ? ' is-zero' : ''}" x="${Y_AXIS_W - 9}" y="${(y + 4).toFixed(2)}" text-anchor="end">${esc(isZero ? '0' : signedText(tick, 2))}</text>`;
  }
  grid += `<line class="monthly-zero-line" x1="${plotLeft}" y1="${yOf(0).toFixed(2)}" x2="${W - plotRight}" y2="${yOf(0).toFixed(2)}"></line>`;

  let segments = '';
  for (let i = 1; i < months.length; i += 1) {
    const prev = months[i - 1];
    const cur = months[i];
    if (!prev.info || !cur.info) continue; // a month without feedback breaks the line
    const x1 = xOf(i - 1), y1 = yOf(prev.info.value);
    const x2 = xOf(i), y2 = yOf(cur.info.value);
    const v1 = prev.info.value, v2 = cur.info.value;
    if ((v1 > 0 && v2 < 0) || (v1 < 0 && v2 > 0)) {
      const t = Math.abs(v1) / (Math.abs(v1) + Math.abs(v2));
      const zeroX = x1 + (x2 - x1) * t;
      const zeroY = yOf(0);
      segments += dataLine(x1, y1, zeroX, zeroY, classOf(v1));
      segments += dataLine(zeroX, zeroY, x2, y2, classOf(v2));
    } else {
      segments += dataLine(x1, y1, x2, y2, classOf(v1 !== 0 ? v1 : v2));
    }
  }

  let pointHtml = '';
  months.forEach((m, index) => {
    if (!m.info) return;
    const x = xOf(index), y = yOf(m.info.value);
    const isCurrent = m.month === reportMonth;
    const label = `${formatMonthKey(m.month)} · 掌握变化 ${m.info.signed}（${m.info.tag}）· ${m.feedback_count} 条反馈`;
    let labelY = y + (m.info.value >= 0 ? -12 : 18);
    if (labelY < 17) labelY = y + 20;
    else if (labelY > H - bottom - 5) labelY = y - 13;
    pointHtml += `<g class="monthly-point-group" role="img" aria-label="${esc(label)}">
      <title>${esc(label)}</title>
      <circle class="monthly-point-hit" cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${isCurrent ? 16 : 13}"></circle>
      <circle class="monthly-point ${m.info.className}${isCurrent ? ' current' : ''}" cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${isCurrent ? 5.8 : 4.2}"></circle>
      ${isCurrent ? `<text class="monthly-current-label ${m.info.className}" x="${x.toFixed(2)}" y="${labelY.toFixed(2)}" text-anchor="middle">${esc(m.info.signed)}</text>` : ''}
    </g>`;
  });

  let xLabels = '';
  months.forEach((m, index) => {
    const x = xOf(index);
    const current = m.month === reportMonth;
    xLabels += `<text class="monthly-month-label${current ? ' is-current' : ''}" x="${x.toFixed(2)}" y="${H - 14}" text-anchor="middle">${esc(m.month.replace('-', '.'))}</text>`;
  });

  const withData = months.filter((m) => m.info).length;
  const aria = `各月掌握变化折线图：${formatMonthKey(months[0].month)}至${formatMonthKey(reportMonth)}，共 ${months.length} 个月，其中 ${withData} 个月有反馈。向上表示更熟练，向下表示更需要关注。`;
  return `<div class="monthly-chart-shell">
    <svg class="monthly-y-axis" width="${Y_AXIS_W}" height="${H}" viewBox="0 0 ${Y_AXIS_W} ${H}" aria-hidden="true" focusable="false">${yAxis}</svg>
    <div class="monthly-chart-scroll" tabindex="0" role="group" aria-label="可左右滚动查看全部月份">
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}">
        ${grid}${segments}${pointHtml}${xLabels}
      </svg>
    </div>
  </div>`;
}

function reportRetryButtonHtml(report) {
  if (report.aiStatus === 'ok') return '';
  if (!state.settings?.ai?.configured) {
    return `<div class="ai-actions"><a class="btn btn-ghost btn-sm" href="#/settings">${icon('key', 15)}去设置 API</a></div>`;
  }
  return `<div class="ai-actions"><button class="btn btn-ghost btn-sm" type="button" id="report-retry-ai">${icon('refresh', 15)}重试 AI 总结</button><span class="hint">只重试 AI 文字，不重新统计、不重复扣已经成功的费用。</span></div>`;
}

function reportHtml(report, subject) {
  const snap = report.snapshot;
  if (!snap) return `<section class="page report-page"><header class="page-header"><div class="page-header-main"><a class="back-link" href="#/today">${icon('arrowLeft', 15)}返回今日</a><h1 class="page-title">${formatMonthKey(report.month)} 月报</h1><p class="page-subtitle">这份报告的快照数据无法读取，不能显示统计。</p></div></header><div class="card"><div class="empty-state"><div class="empty-icon">${icon('alertTriangle', 25)}</div><div class="empty-title">月报快照损坏</div><p class="empty-text">请到「更多 → 健康检查」查看具体问题。</p><div class="empty-actions"><a class="btn btn-primary" href="#/more">去更多</a></div></div></div></section>`;
  const completion = snap.completion || {};
  const mastery = snap.mastery || {};
  const states = mastery.states || {};
  const totalFeedback = Number(mastery.feedback_count) || 0;
  const stateRows = [
    ['easy', '很顺'], ['ok', '基本会'], ['hint', '需要提示'], ['lost', '完全不会'],
  ].map(([key, label]) => {
    const count = states[key] || 0;
    const pct = totalFeedback ? Math.round((count / totalFeedback) * 100) : 0;
    return `<div class="state-bar-row"><span>${label}</span><span class="state-bar-track"><span class="state-bar-fill" style="width:${pct}%"></span></span><span class="state-bar-value">${count} 次 · ${pct}%</span></div>`;
  }).join('');
  const half = (label, h) => {
    const count = Number(h?.count) || 0;
    if (!count) return `<div class="half-card steady"><div class="half-label">${label}</div><div class="half-value steady">暂无数据</div><div class="half-note">这段时间没有反馈</div></div>`;
    const d = masteryChange(h.avg_delta_weight);
    return `<div class="half-card ${d.className}"><div class="half-label">${label}</div><div class="half-value ${d.className}">${esc(d.phrase)}</div><div class="half-note">${count} 条反馈</div></div>`;
  };
  const knowledge = snap.knowledge || [];
  const weakest = snap.weakest;
  const knowledgeHtml = knowledge.length
    ? knowledge.map((k) => {
        const weak = weakest && pathKeyOf(k.category) === pathKeyOf(weakest.category);
        return `<div class="knowledge-row ${weak ? 'weakest' : ''}"><span class="knowledge-name">${esc(k.category_label)} ${weak ? '<span class="weakest-badge">最需关注</span>' : ''}</span><span class="knowledge-count">${k.question_count} 道错题</span><span class="knowledge-weight">平均权重 ${Number(k.avg_weight).toFixed(2)}</span></div>`;
      }).join('')
    : '<div class="report-empty">这个科目还没有错题数据。</div>';
  let aiBlock = '';
  if (report.aiStatus === 'ok' && report.aiSummary) {
    aiBlock = `<div class="ai-content">${renderMarkdown(report.aiSummary)}</div>`;
  } else if (report.aiStatus === 'not_configured') {
    aiBlock = '<p class="ai-status">还没有配置模型 API 密钥，所以这次只保存了本地统计报告。配置后可以回来重试 AI 总结，统计数字不会被重新计算或修改。</p>';
  } else if (report.aiStatus === 'skipped') {
    aiBlock = '<p class="ai-status">生成报告时选择了不调用 AI，所以只保存了本地统计。现在仍可以重试 AI 总结；只调用一次，成功后不会重复扣费。</p>';
  } else if (report.aiStatus === 'failed') {
    aiBlock = `<p class="ai-status ai-error">AI 总结这次没有生成成功：${esc(report.aiError || '模型没有返回可用内容')}。本地统计已经保存，可以稍后重试 AI。</p>`;
  } else {
    aiBlock = '<p class="ai-status">AI 总结目前不可用。</p>';
  }
  const metric = (value, label, note) => `<div class="metric"><div class="metric-value">${value ?? 0}</div><div class="metric-label">${label}</div><div class="metric-note">${note}</div></div>`;
  const masteryEmpty = `<div class="report-empty">${icon('chart', 20)}<span>本月还没有反馈数据。完成题目后点「做完了」并提交四档反馈，这里会显示本月掌握变化和各月趋势。</span></div>`;
  return `<section class="page report-page">
    <header class="page-header">
      <div class="page-header-main">
        <a class="back-link" href="#/today">${icon('arrowLeft', 15)}返回今日</a>
        <h1 class="page-title">${formatMonthKey(report.month)} 月报</h1>
        <p class="page-subtitle">${esc(subject?.name || snap.subject_name || '')} · 生成于 ${formatDateTime(report.generatedAt)} · 生成时刻的数据快照</p>
      </div>
      <div class="page-header-actions"><a class="btn btn-ghost btn-sm" href="#/more">${icon('fileText', 15)}往期月报</a></div>
    </header>
    <div class="report-stack">
      <section class="report-card report-summary">
        <div class="report-section-head">
          <div><h2 class="report-h2">打卡与完成度</h2><p class="report-sub">这个月做了多少题、哪几天在坚持。</p></div>
          <span class="pill">坚持记录</span>
        </div>
        <div class="summary-layout">
          <div class="summary-metrics">
            <div class="metric-grid">
              ${metric(completion.days, '完成天数', '有完成记录的自然日')}
              ${metric(completion.total, '总完成题数', '含加练')}
              ${metric(completion.extra, '加练数', '超过每日目标的次数')}
              ${metric(completion.longest_streak, '最长连续天数', '月内连续完成自然日')}
            </div>
            <p class="report-note">每日目标：${esc(Number(snap.daily_target) || 5)} 道；加练是超过目标的次数。</p>
          </div>
          <div class="summary-dots">
            <div class="summary-dots-head"><div><h3 class="report-h3">完成度日历</h3></div></div>
            <div class="summary-dots-body">
              ${renderGreenDots(snap)}
              <div class="dots-caption">
                <div class="dots-legend"><span class="dots-legend-label">完成题数</span></div>
                <div class="dots-colorbar" role="img" aria-label="颜色由浅到深，对应每天完成 0 题到 10 题以上">
                  ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((level) => `<span class="dot g${level}"></span>`).join('')}
                </div>
                <div class="dots-scale"><span>0 题</span><span>5 题</span><span>10+ 题</span></div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="report-card report-mastery">
        <div class="report-section-head">
          <div><h2 class="report-h2">掌握变化</h2><p class="report-sub">把每月反馈前后的权重变化，换算成掌握变化。</p></div>
        </div>
        ${totalFeedback ? `
          ${masterySummaryHtml(mastery)}
          <div class="monthly-trend-block">
            <div class="monthly-trend-head">
              <div class="monthly-trend-head-main">
                <h3 class="report-h3">各月掌握变化</h3>
                <p class="report-sub">向上表示更熟练，向下表示更需要关注；零线表示与反馈前持平。</p>
              </div>
              <div class="monthly-direction-labels"><span class="monthly-direction better">↑ 更熟练（掌握提升）</span><span class="monthly-direction worse">↓ 更需要关注（掌握退步）</span></div>
            </div>
            <div id="monthly-trend-chart" class="monthly-trend-chart"></div>
            <p class="report-note monthly-trend-note">数值按每月反馈前后的权重变化换算。</p>
          </div>
          <div class="mastery-detail-grid">
            <div class="report-subblock">
              <h3 class="report-h3">本月四档反馈分布</h3>
              <p class="report-sub">${totalFeedback} 条反馈中，每一档各有多少。</p>
              <div class="state-bars">${stateRows}</div>
            </div>
            <div class="report-subblock">
              <h3 class="report-h3">前半月 / 后半月</h3>
              <p class="report-sub">按反馈日期分成前半月和后半月。</p>
              <div class="half-grid">${half('前半月（1–15 日）', mastery.first_half)}${half('后半月（16 日–月末）', mastery.second_half)}</div>
            </div>
          </div>
        ` : masteryEmpty}
      </section>

      <section class="report-card report-knowledge">
        <div class="report-section-head">
          <div><h2 class="report-h2">知识点分布</h2><p class="report-sub">生成报告时刻，按当前题目的主分类汇总；平均权重越高，越需要优先复习。</p></div>
          ${weakest ? `<span class="pill pill-amber">最需关注：${esc(weakest.category_label)}</span>` : ''}
        </div>
        <div class="knowledge-list">${knowledgeHtml}</div>
      </section>

      <section class="report-card report-ai">
        <div class="report-section-head">
          <div><h2 class="report-h2">AI 月度总结与下月建议</h2><p class="report-sub">AI 只写文字；上面的统计数字由本地代码计算，AI 不会修改。生成成功后不重复调用。</p></div>
        </div>
        ${aiBlock}
        ${reportRetryButtonHtml(report)}
      </section>
    </div>
    <p class="report-note">报告是生成时刻的数据快照：之后新增的题、反馈或权重变化不会改写这份往期报告。</p>
  </section>`;
}

let reportResizeAbort = null;

function paintMonthlyTrendChart(report) {
  const host = mainEl.querySelector('#monthly-trend-chart');
  if (!host) return;
  host.innerHTML = renderMonthlyTrendChart(report.snapshot?.mastery, report.month, host.clientWidth);
  const scroller = host.querySelector('.monthly-chart-scroll');
  if (!scroller) return;
  const showLatest = () => { scroller.scrollLeft = scroller.scrollWidth; };
  showLatest();
  requestAnimationFrame(showLatest);
}

function paintReport(report, subject, seq) {
  reportResizeAbort?.abort();
  reportResizeAbort = null;
  mainEl.innerHTML = reportHtml(report, subject);
  mainEl.scrollTop = 0;
  mainEl.querySelector('#report-retry-ai')?.addEventListener('click', () => void retryReportAiFlow(report.month));
  paintMonthlyTrendChart(report);
  const chartHost = mainEl.querySelector('#monthly-trend-chart');
  if (chartHost) {
    const controller = new AbortController();
    reportResizeAbort = controller;
    let resizeFrame = 0;
    window.addEventListener('resize', () => {
      if (!chartHost.isConnected) return;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (chartHost.isConnected) paintMonthlyTrendChart(report);
      });
    }, { signal: controller.signal });
    window.addEventListener('hashchange', () => controller.abort(), { signal: controller.signal, once: true });
  }
}

async function retryReportAiFlow(month) {
  if (!state.subjectId) return;
  const attempt = async (extra = {}) => {
    const res = await withBusy('正在请 AI 写月报总结……', () => api(`/api/subjects/${encodeURIComponent(state.subjectId)}/reports/${encodeURIComponent(month)}/retry-ai`, {
      method: 'POST', body: extra,
    }));
    return res.report;
  };
  try {
    let report;
    try { report = await attempt(); }
    catch (err) {
      if (err.code !== 'COST_LIMIT') throw err;
      const choice = await openCostDialog({
        kind: 'report', allowSkip: false, spentCny: err.details?.spentCny ?? 0, limitCny: err.details?.limitCny ?? 0, month: err.details?.month || month,
      });
      if (choice !== 'confirm') return;
      report = await attempt({ confirmOverLimit: true });
    }
    void refreshBootstrap();
    paintReport(report, currentSubject(), state.activeSeq);
    if (report.aiStatus === 'ok') toast('AI 月报总结已生成。', 'success');
    else toast(`AI 总结仍未成功：${report.aiError || '模型没有返回可用内容'}。本地统计没有变化。`, 'warn', 5000);
  } catch (err) { errToast(err); }
}

async function renderReport(month, seq) {
  if (!/^\d{4}-\d{2}$/.test(month || '')) { navigate('#/more'); return; }
  if (!state.subjectId) { mainEl.innerHTML = noSubjectPage('fileText', '还没有科目', '月报属于每个科目；先新建科目并完成一些题，月报里才有内容。'); bindNewSubjectButtons(); return; }
  const subject = currentSubject();
  mainEl.innerHTML = `<section class="page report-page"><div class="boot-loading" style="min-height:260px"><div class="spinner"></div><p>正在读取月报……</p></div></section>`;
  try {
    const res = await api(`/api/subjects/${encodeURIComponent(state.subjectId)}/reports/${encodeURIComponent(month)}`);
    if (seq !== state.activeSeq || state.subjectId !== subject.id) return;
    paintReport(res.report, subject, seq);
  } catch (err) {
    if (seq !== state.activeSeq) return;
    mainEl.innerHTML = `<section class="page report-page"><header class="page-header"><div class="page-header-main"><a class="back-link" href="#/today">${icon('arrowLeft', 15)}返回今日</a><h1 class="page-title">${formatMonthKey(month)} 月报</h1></div></header><div class="card"><div class="empty-state"><div class="empty-icon">${icon('fileText', 25)}</div><div class="empty-title">${err.code === 'REPORT_NOT_FOUND' ? '这份月报还没有生成' : '月报读取失败'}</div><p class="empty-text">${esc(messageOf(err))}</p><div class="empty-actions"><a class="btn btn-primary" href="#/today">返回今日</a><a class="btn btn-ghost" href="#/more">去更多</a></div></div></div></section>`;
  }
}

/* ---------- boot ---------- */
function bootErrorHtml(err) {
  return `<div class="boot-loading"><div class="empty-icon">${icon('alertTriangle', 26)}</div><h2 class="empty-title">程序暂时打不开</h2><p class="empty-text" style="max-width:520px">${esc(messageOf(err))}</p><div class="empty-actions"><button class="btn btn-primary" type="button" id="boot-retry">重试</button><button class="btn btn-ghost" type="button" id="boot-reload">刷新页面</button></div></div>`;
}

function scheduleMidnightRefresh() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 3);
  const delay = Math.max(1000, next.getTime() - now.getTime());
  setTimeout(() => {
    scheduleMidnightRefresh();
    void refreshBootstrap();
    if (state.view === 'today' && !todayNotePanel?.isDirty()) void refreshToday();
  }, delay);
}

async function handleRouteHashChange() {
  if (!(await guardOpenNotePanelsForLeave())) {
    if (location.hash !== lastRenderedHash) {
      try { history.replaceState(null, '', lastRenderedHash || '#/today'); } catch { /* ignore */ }
    }
    return;
  }
  lastRenderedHash = location.hash || '#/today';
  renderRoute();
}

async function init() {
  applyTheme('dark');
  try {
    const data = await api('/api/bootstrap');
    state.boot = data;
    state.settings = data.settings;
    state.subjects = data.subjects;
    state.subjectId = data.lastSubjectId;
    applyTheme(data.settings.theme);
    ensureSubjectSelection();
    renderSidebar();
    lastRenderedHash = location.hash || '#/today';
    window.addEventListener('hashchange', () => { void handleRouteHashChange(); });
    window.addEventListener('beforeunload', (event) => {
      if (todayNotePanel?.isDirty() || bankNoteDrawer?.panel?.isDirty()) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
    renderRoute();
    scheduleMidnightRefresh();
  } catch (err) {
    mainEl.innerHTML = bootErrorHtml(err);
    mainEl.querySelector('#boot-retry')?.addEventListener('click', () => location.reload());
    mainEl.querySelector('#boot-reload')?.addEventListener('click', () => location.reload());
  }
}

void init();
