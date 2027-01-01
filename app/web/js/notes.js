import { api, esc, icon, toast, openModal, openConfirm, openLightbox } from './core.js';

const MAX_NOTE_IMAGES = 9;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
let editorSeq = 0;
let assetSeq = 0;

function normalizeView(value) { return value === 'grid' ? 'grid' : 'list'; }

function revokeAsset(asset) {
  if (asset?.kind === 'new' && asset.url && !asset.revoked) {
    try { URL.revokeObjectURL(asset.url); } catch { /* ignore */ }
    asset.revoked = true;
  }
}

function normalizeAssets(images) {
  return (images || []).map((img) => {
    if (img.kind === 'new') return { ...img };
    if (img.kind === 'existing') return { ...img };
    return { kind: 'existing', id: img.id, fileName: img.fileName || '', url: img.url };
  });
}

function supportedImage(file) {
  const typeOk = ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);
  const extOk = /\.(jpe?g|png|webp)$/i.test(file.name || '');
  return file.type ? typeOk : extOk;
}

function filesFromClipboard(event) {
  const files = [];
  for (const item of event.clipboardData?.items || []) {
    if (item.kind !== 'file' || !(item.type || '').startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

function dragHasFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

function plainTextFromHtml(html) {
  if (!html) return '';
  const box = document.createElement('div');
  box.innerHTML = String(html);
  return (box.textContent || '').replace(/\u00a0/g, ' ');
}

export function noteDraftHasContent(draft) {
  const images = draft?.images || [];
  const html = draft?.html || '';
  return images.length > 0 || plainTextFromHtml(html).trim().length > 0;
}

export function buildNoteFormData({ html = '', images = [] } = {}) {
  const form = new FormData();
  form.append('html', html);
  const order = [];
  let newIndex = 0;
  for (const image of images) {
    if (image.kind === 'existing' && image.id) {
      order.push(`existing:${image.id}`);
    } else if (image.file) {
      order.push(`new:${newIndex}`);
      form.append('images', image.file, image.file.name || `note-${newIndex + 1}.png`);
      newIndex += 1;
    }
  }
  form.append('imageOrder', JSON.stringify(order));
  return form;
}

function galleryToggleHtml(view) {
  return `<div class="note-view-toggle" role="group" aria-label="笔记图片显示方式">
    <button type="button" class="note-view-btn${view === 'list' ? ' is-active' : ''}" data-note-gallery-view="list" title="列表显示" aria-label="列表显示" aria-pressed="${view === 'list'}">${icon('listView', 15)}</button>
    <button type="button" class="note-view-btn${view === 'grid' ? ' is-active' : ''}" data-note-gallery-view="grid" title="网格显示" aria-label="网格显示" aria-pressed="${view === 'grid'}">${icon('gridView', 15)}</button>
  </div>`;
}

function noteImageHeadHtml(count, view) {
  return `<div class="note-image-head"><span>图片 ${count} 张</span>${count >= 2 ? galleryToggleHtml(view) : ''}</div>`;
}

function noteViewImagesHtml(images, view) {
  if (!images.length) return '';
  return `<div class="note-image-head"><span>图片 ${images.length} 张</span>${images.length >= 2 ? galleryToggleHtml(view) : ''}</div>
    <div class="note-gallery is-${view}">
      ${images.map((img, i) => `<button type="button" class="note-gallery-item" data-note-preview="${i}" aria-label="放大第 ${i + 1} 张笔记图片"><img src="${esc(img.url)}" alt="笔记图片 ${i + 1}" loading="lazy"></button>`).join('')}
    </div>`;
}

function showLeaveChoice() {
  return new Promise((resolve) => {
    let choice = 'cancel';
    const modal = openModal({
      title: '笔记还没有保存',
      size: 'sm',
      dismissible: true,
      body: `<div class="note-leave-body"><p>这道题的笔记还没有保存。</p><p class="note-leave-sub">保存后可以继续查看；放弃会恢复上一次保存的内容。</p></div>`,
      footer: `<button class="btn btn-ghost" type="button" data-note-leave="cancel">继续编辑</button><button class="btn btn-ghost" type="button" data-note-leave="discard">放弃修改</button><button class="btn btn-primary" type="button" data-note-leave="save">保存</button>`,
      initialFocus: '[data-note-leave="save"]',
      onClose: () => resolve(choice),
    });
    modal.footEl.querySelectorAll('[data-note-leave]').forEach((btn) => {
      btn.addEventListener('click', () => {
        choice = btn.dataset.noteLeave;
        modal.close(choice);
      });
    });
  });
}

/**
 * The rich-text editor used by the note sidebars and the upload page.
 * It intentionally accepts only plain pasted text and image files; bold,
 * underline and line breaks are produced by the toolbar and keyboard shortcuts.
 */
export function createNoteEditor({
  container, html = '', images = [], view = 'list',
  onChange = null, onViewChange = null, onClearRequest = null,
  revokeOnDestroy = true,
} = {}) {
  editorSeq += 1;
  const uid = `note-editor-${editorSeq}`;
  let assets = normalizeAssets(images).slice(0, MAX_NOTE_IMAGES);
  let currentView = normalizeView(view);
  let dirty = false;
  let destroyed = false;
  let dragIndex = null;
  let dropTarget = null;
  const controller = new AbortController();
  const signal = controller.signal;
  const on = (target, type, handler, options = {}) => target.addEventListener(type, handler, { ...options, signal });

  container.innerHTML = `<div class="note-editor">
    <div class="note-editor-toolbar" role="toolbar" aria-label="笔记格式">
      <button type="button" class="note-tool-btn" data-note-format="bold" title="加粗 (Ctrl+B)" aria-label="加粗" aria-pressed="false"><span class="note-glyph-bold">B</span></button>
      <button type="button" class="note-tool-btn" data-note-format="underline" title="下划线 (Ctrl+U)" aria-label="下划线" aria-pressed="false"><span class="note-glyph-underline">U</span></button>
      <span class="note-toolbar-spacer"></span>
      <button type="button" class="note-tool-btn note-clear-tool" data-note-clear title="清空笔记" aria-label="清空笔记">${icon('trash', 16)}</button>
    </div>
    <div class="note-content-editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="笔记内容" data-placeholder="写下自己的想法、相关知识点……"></div>
    <div class="note-editor-images"></div>
    <p class="note-inline-error" role="alert" hidden></p>
    <input class="note-file-input" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden>
  </div>`;
  const root = container.querySelector('.note-editor');
  const editor = root.querySelector('.note-content-editor');
  const imagesHost = root.querySelector('.note-editor-images');
  const fileInput = root.querySelector('.note-file-input');
  const errorEl = root.querySelector('.note-inline-error');
  const clearBtn = root.querySelector('[data-note-clear]');
  const formatButtons = [...root.querySelectorAll('[data-note-format]')];
  editor.innerHTML = html || '';

  function getDraft() {
    return { html: editor.innerHTML, images: assets.slice() };
  }

  function emit() {
    if (onChange) onChange(getDraft());
  }

  function hasContent() {
    const text = (editor.textContent || '').replace(/\u00a0/g, ' ').trim();
    return text.length > 0 || assets.length > 0;
  }

  function updateToolbar() {
    const empty = !(editor.textContent || '').replace(/\u00a0/g, ' ').trim();
    editor.classList.toggle('is-empty', empty);
    clearBtn.hidden = !hasContent();
  }

  function queryState(command) {
    try { return Boolean(document.queryCommandState(command)); } catch { return false; }
  }

  function syncFormatButtons() {
    formatButtons.forEach((btn) => {
      const active = queryState(btn.dataset.noteFormat);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function markDirty() {
    dirty = true;
    updateToolbar();
    emit();
  }

  function showError(message = '') {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function setReadonly(readonly) {
    editor.contentEditable = readonly ? 'false' : 'true';
    root.classList.toggle('is-busy', Boolean(readonly));
    formatButtons.forEach((btn) => { btn.disabled = Boolean(readonly); });
    clearBtn.disabled = Boolean(readonly);
  }

  function renderImages() {
    const count = assets.length;
    const head = count ? noteImageHeadHtml(count, currentView) : '';
    const items = assets.map((img, index) => `<div class="note-gallery-item is-editable" draggable="true" data-note-image-index="${index}" title="拖动调整顺序">
      <img src="${esc(img.url)}" alt="笔记图片 ${index + 1}" draggable="false">
      <button type="button" class="note-image-remove" data-note-image-remove="${index}" title="移除图片" aria-label="移除第 ${index + 1} 张笔记图片">${icon('close', 11)}</button>
    </div>`).join('');
    const add = `<button type="button" class="note-gallery-add" data-note-add-image title="添加图片" aria-label="添加图片">${icon('plus', 16)}<span>添加图片</span></button>`;
    imagesHost.innerHTML = `${head}<div class="note-gallery is-${currentView}">${items}${add}</div>`;
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      if (assets.length >= MAX_NOTE_IMAGES) {
        toast(`一道题的笔记最多 ${MAX_NOTE_IMAGES} 张图片，已经满了。`, 'info');
        break;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        toast(`图片「${file.name || '这张图'}」超过 20 MB，没有添加。`, 'warn', 4200);
        continue;
      }
      if (!supportedImage(file)) {
        toast(`「${file.name || '这个文件'}」不是 JPG / PNG / WebP 图片，没有添加。`, 'warn', 4200);
        continue;
      }
      assetSeq += 1;
      assets.push({
        kind: 'new', key: `new-${assetSeq}`, file,
        fileName: file.name || `note-${assetSeq}.png`,
        url: URL.createObjectURL(file),
      });
      added += 1;
    }
    if (added) {
      dragIndex = null;
      renderImages();
      markDirty();
    }
  }

  function removeFile(index) {
    if (index < 0 || index >= assets.length) return;
    const [removed] = assets.splice(index, 1);
    revokeAsset(removed);
    dragIndex = null;
    renderImages();
    markDirty();
  }

  function setGalleryView(next, notify = true) {
    const value = normalizeView(next);
    if (value === currentView) return;
    currentView = value;
    renderImages();
    if (notify && onViewChange) onViewChange(currentView);
  }

  function clearDropMarks() {
    root.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
    dropTarget = null;
  }

  function applyFormat(command) {
    editor.focus();
    try { document.execCommand('styleWithCSS', false, false); } catch { /* ignore */ }
    let changed = false;
    try { changed = document.execCommand(command); } catch { changed = false; }
    syncFormatButtons();
    if (changed) markDirty();
    else updateToolbar();
  }

  function handleEditorKeydown(event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key === 'b' || key === 'u') {
        event.preventDefault();
        applyFormat(key === 'b' ? 'bold' : 'underline');
      }
      return;
    }
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      try { document.execCommand('insertLineBreak'); } catch { /* ignore */ }
      markDirty();
    }
  }

  function handlePaste(event) {
    const files = filesFromClipboard(event);
    event.preventDefault();
    if (files.length) { addFiles(files); return; }
    const text = event.clipboardData?.getData('text/plain') || '';
    if (!text) return;
    // insertText turns line breaks into <div> blocks when the caret is not on
    // an empty line. Those blocks would collapse to a single line once the
    // server sanitizes the note to bold/underline/<br>, so insert plain lines
    // and explicit breaks instead.
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) { try { document.execCommand('insertLineBreak'); } catch { /* ignore */ } }
      if (lines[i]) { try { document.execCommand('insertText', false, lines[i]); } catch { /* ignore */ } }
    }
    markDirty();
  }

  function handleDragStart(event) {
    const tile = event.target.closest?.('[data-note-image-index]');
    if (!tile || event.target.closest('[data-note-image-remove]')) { event.preventDefault(); return; }
    dragIndex = Number(tile.dataset.noteImageIndex);
    clearDropMarks();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(dragIndex));
    setTimeout(() => { try { tile.classList.add('is-dragging'); } catch { /* ignore */ } }, 0);
  }

  function handleDragOver(event) {
    if (dragIndex !== null) {
      const addTile = event.target.closest?.('[data-note-add-image]');
      const tile = event.target.closest?.('[data-note-image-index]');
      if (!tile && !addTile) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      root.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
      if (addTile) {
        addTile.classList.add('drop-before');
        dropTarget = { index: assets.length, after: false };
        return;
      }
      const index = Number(tile.dataset.noteImageIndex);
      const rect = tile.getBoundingClientRect();
      const after = currentView === 'grid'
        ? event.clientX > rect.left + rect.width / 2
        : event.clientY > rect.top + rect.height / 2;
      tile.classList.add(after ? 'drop-after' : 'drop-before');
      dropTarget = { index, after };
      return;
    }
    if (dragHasFiles(event)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      root.classList.add('is-file-dragover');
    }
  }

  function handleDrop(event) {
    if (dragIndex !== null) {
      event.preventDefault();
      event.stopPropagation();
      const from = dragIndex;
      if (dropTarget) {
        const { index: to, after } = dropTarget;
        const [moved] = assets.splice(from, 1);
        let insertAt = from < to ? to - 1 : to;
        if (after) insertAt += 1;
        insertAt = Math.max(0, Math.min(assets.length, insertAt));
        assets.splice(insertAt, 0, moved);
        dragIndex = null;
        clearDropMarks();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        renderImages();
        markDirty();
      } else {
        dragIndex = null;
        clearDropMarks();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
      }
      return;
    }
    if (dragHasFiles(event)) {
      event.preventDefault();
      root.classList.remove('is-file-dragover');
      addFiles(event.dataTransfer.files);
    }
  }

  function handleDragEnd() {
    dragIndex = null;
    root.classList.remove('is-file-dragover');
    root.querySelectorAll('.is-dragging, .drop-before, .drop-after').forEach((el) => el.classList.remove('is-dragging', 'drop-before', 'drop-after'));
    dropTarget = null;
  }

  on(root, 'click', (event) => {
    const formatBtn = event.target.closest('[data-note-format]');
    if (formatBtn) { event.preventDefault(); applyFormat(formatBtn.dataset.noteFormat); return; }
    const viewBtn = event.target.closest('[data-note-gallery-view]');
    if (viewBtn) { event.preventDefault(); setGalleryView(viewBtn.dataset.noteGalleryView); return; }
    const addBtn = event.target.closest('[data-note-add-image]');
    if (addBtn) { event.preventDefault(); fileInput.click(); return; }
    const removeBtn = event.target.closest('[data-note-image-remove]');
    if (removeBtn) { event.preventDefault(); removeFile(Number(removeBtn.dataset.noteImageRemove)); return; }
    const clearButton = event.target.closest('[data-note-clear]');
    if (clearButton) { event.preventDefault(); if (hasContent() && onClearRequest) onClearRequest(); }
  });
  on(root, 'mousedown', (event) => {
    if (event.target.closest('[data-note-format]')) event.preventDefault();
  });
  on(root, 'dragstart', handleDragStart);
  on(root, 'dragover', handleDragOver);
  on(root, 'drop', handleDrop);
  on(root, 'dragend', handleDragEnd);
  on(root, 'dragleave', (event) => {
    if (event.target === root || !root.contains(event.relatedTarget)) root.classList.remove('is-file-dragover');
  });
  on(fileInput, 'change', () => { addFiles(fileInput.files); fileInput.value = ''; });
  on(editor, 'input', () => { markDirty(); syncFormatButtons(); });
  on(editor, 'keydown', handleEditorKeydown);
  on(editor, 'paste', handlePaste);
  on(editor, 'keyup', syncFormatButtons);
  on(editor, 'mouseup', syncFormatButtons);

  renderImages();
  updateToolbar();
  syncFormatButtons();

  return {
    root,
    editor,
    getDraft,
    hasContent,
    isDirty: () => dirty,
    showError,
    setReadonly,
    focus() {
      try {
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } catch { /* ignore */ }
    },
    clear() {
      for (const asset of assets) revokeAsset(asset);
      assets = [];
      editor.innerHTML = '';
      renderImages();
      markDirty();
      syncFormatButtons();
      try { editor.focus(); } catch { /* ignore */ }
    },
    setView(next) { setGalleryView(next, false); },
    destroy({ revokeNew = revokeOnDestroy } = {}) {
      if (destroyed) return;
      destroyed = true;
      controller.abort();
      if (revokeNew) for (const asset of assets) revokeAsset(asset);
      try { container.replaceChildren(); } catch { /* ignore */ }
    },
  };
}

/**
 * A reading/editing note panel. The app owns the surrounding inline column or
 * slide-over drawer; this component owns only the panel and its edit state.
 */
export function createNotePanel({
  container, subjectId, questionId, initialNote, view = 'list',
  onViewChange = null, onSaved = null, onClose = null, onOpenQuestion = null, showOpenQuestion = false,
} = {}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const root = document.createElement('div');
  root.className = 'note-panel';
  container.replaceChildren(root);
  let note = initialNote || { questionId, exists: false, html: '', text: '', images: [], updatedAt: null };
  let currentView = normalizeView(view);
  let editing = !note.exists;
  let saving = false;
  let clearing = false;
  let closed = false;
  let editor = null;
  let saveButton = null;

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || closed) return;
    if (document.querySelector('.modal-layer, .lightbox-layer')) return;
    event.preventDefault();
    void requestClose();
  }, { capture: true, signal });

  function destroyEditor() {
    if (!editor) return;
    editor.destroy();
    editor = null;
  }

  function showError(message) {
    if (editor) editor.showError(message);
    else toast(message, 'error', 4800);
  }

  function setSaving(state, label = '保存中…') {
    if (!saveButton) return;
    saveButton.disabled = Boolean(state);
    saveButton.textContent = state ? label : '保存';
  }

  function headerHtml() {
    const actions = [];
    if (!editing) {
      if (showOpenQuestion && onOpenQuestion) actions.push('<button type="button" class="note-text-btn" data-note-action="open-question">查看题目</button>');
      actions.push('<button type="button" class="note-text-btn" data-note-action="edit">编辑</button>');
    } else {
      actions.push('<button type="button" class="note-text-btn is-primary" data-note-action="save">保存</button>');
      actions.push('<button type="button" class="note-text-btn" data-note-action="cancel">取消</button>');
    }
    actions.push('<button type="button" class="note-text-btn" data-note-action="close">收起</button>');
    return `<div class="note-head">
      <div class="note-title">${icon('notebook', 16)}<span>我的笔记</span></div>
      <div class="note-head-actions">${actions.join('')}</div>
    </div>`;
  }

  function readBodyHtml() {
    const html = note.html ? `<div class="note-rich">${note.html}</div>` : '';
    return `<div class="note-read">${html}${noteViewImagesHtml(note.images || [], currentView)}</div>`;
  }

  function render() {
    if (closed) return;
    destroyEditor();
    root.innerHTML = `${headerHtml()}<div class="note-body" data-note-body>${editing ? '' : readBodyHtml()}</div>`;
    saveButton = root.querySelector('[data-note-action="save"]');
    if (editing) {
      const mount = document.createElement('div');
      root.querySelector('.note-body').appendChild(mount);
      editor = createNoteEditor({
        container: mount,
        html: note.html || '',
        images: normalizeAssets(note.images || []),
        view: currentView,
        onViewChange: handleViewChange,
        onClearRequest: () => void requestClear(),
      });
      editor.showError('');
      if (!note.html && !note.images?.length) requestAnimationFrame(() => editor?.focus());
    }
  }

  function handleViewChange(next) {
    currentView = normalizeView(next);
    if (onViewChange) onViewChange(currentView);
  }

  function setReadView(next) {
    currentView = normalizeView(next);
    if (onViewChange) onViewChange(currentView);
    render();
  }

  async function save() {
    if (saving || clearing || !editor || closed) return false;
    const draft = editor.getDraft();
    saving = true;
    setSaving(true);
    editor.setReadonly(true);
    try {
      const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(questionId)}/note`, {
        method: 'PUT', form: buildNoteFormData(draft),
      });
      note = res.note;
      saving = false;
      if (onSaved) onSaved(note);
      if (!note.exists) {
        toast('空笔记不会保存。', 'info', 2400);
        closeDirect();
        return true;
      }
      editing = false;
      destroyEditor();
      render();
      toast('笔记已保存。', 'success', 2200);
      return true;
    } catch (err) {
      saving = false;
      editor?.setReadonly(false);
      setSaving(false);
      showError(messageOf(err));
      errToast(err);
      return false;
    }
  }

  function cancelEditing() {
    if (closed || saving || clearing) return;
    destroyEditor();
    editing = false;
    if (!note.exists) { closeDirect(); return; }
    render();
  }

  async function requestClear() {
    if (!editor || clearing || saving || closed) return;
    if (!editor.hasContent()) return;
    const ok = await openConfirm({
      title: '清空笔记',
      message: '要清空这道题的笔记吗？',
      detail: '文字和图片都会被移除，题目不受影响；笔记图片会进入图片回收站。',
      confirmLabel: '清空笔记',
      danger: true,
      initialFocus: '.btn-ghost',
    });
    if (!ok || closed) return;
    clearing = true;
    const oldText = saveButton?.textContent;
    if (saveButton) saveButton.disabled = true;
    editor.setReadonly(true);
    try {
      const res = await api(`/api/subjects/${encodeURIComponent(subjectId)}/questions/${encodeURIComponent(questionId)}/note`, {
        method: 'DELETE', body: { confirm: true },
      });
      note = res.note || { questionId, exists: false, html: '', text: '', images: [], updatedAt: null };
      clearing = false;
      if (onSaved) onSaved(note);
      toast('笔记已清空。', 'success', 2400);
      closeDirect();
    } catch (err) {
      clearing = false;
      if (saveButton) { saveButton.disabled = false; saveButton.textContent = oldText || '保存'; }
      if (editor) editor.setReadonly(false);
      showError(messageOf(err));
      errToast(err);
    }
  }

  async function requestClose() {
    if (closed) return true;
    if (saving || clearing) return false;
    if (!editing || !editor || !editor.isDirty()) {
      closeDirect();
      return true;
    }
    const choice = await showLeaveChoice();
    if (closed) return true;
    if (choice === 'discard') {
      closeDirect();
      return true;
    }
    if (choice === 'save') {
      const ok = await save();
      if (!ok) return false;
      if (!closed) closeDirect();
      return true;
    }
    return false;
  }

  async function openQuestion() {
    const done = await requestClose();
    if (done && onOpenQuestion) onOpenQuestion();
  }

  function closeDirect() {
    if (closed) return;
    closed = true;
    controller.abort();
    destroyEditor();
    if (onClose) onClose();
  }

  root.addEventListener('click', (event) => {
    const action = event.target.closest('[data-note-action]');
    if (action) {
      event.preventDefault();
      const name = action.dataset.noteAction;
      if (name === 'edit') {
        if (saving || clearing) return;
        editing = true;
        render();
        requestAnimationFrame(() => editor?.focus());
      } else if (name === 'save') { void save(); }
      else if (name === 'cancel') cancelEditing();
      else if (name === 'close') void requestClose();
      else if (name === 'open-question') void openQuestion();
      return;
    }
    if (editing) return;
    const viewBtn = event.target.closest('[data-note-gallery-view]');
    if (viewBtn) { setReadView(viewBtn.dataset.noteGalleryView); return; }
    const preview = event.target.closest('[data-note-preview]');
    if (preview) {
      openLightbox(note.images || [], Number(preview.dataset.notePreview), { label: '笔记图片预览' });
    }
  }, { signal });

  render();

  return {
    root,
    isDirty: () => Boolean(editing && editor?.isDirty()),
    requestClose,
    save,
    destroy() {
      if (closed) return;
      closed = true;
      controller.abort();
      destroyEditor();
    },
  };
}

/** Collapsible "add a note" composer on the upload form. */
export function createNoteComposer({
  container, draft, view = 'list', onViewChange = null,
} = {}) {
  if (!draft) throw new Error('note composer requires a draft');
  const initialHasContent = noteDraftHasContent(draft);
  if (initialHasContent && !draft.open) draft.open = true;
  let open = Boolean(draft.open);
  container.innerHTML = `<div class="note-composer">
    <button type="button" class="note-composer-toggle" aria-expanded="${open}" data-note-composer-toggle>
      ${icon('notebook', 16)}<span>添加笔记（可选）</span><span class="note-composer-chevron">${icon('chevronDown', 15)}</span>
    </button>
    <div class="note-composer-body" ${open ? '' : 'hidden'}></div>
  </div>`;
  const root = container.querySelector('.note-composer');
  const toggle = root.querySelector('[data-note-composer-toggle]');
  const body = root.querySelector('.note-composer-body');
  const mount = document.createElement('div');
  body.appendChild(mount);
  const editor = createNoteEditor({
    container: mount,
    html: draft.html || '',
    images: draft.images || [],
    view,
    onViewChange: (next) => { if (onViewChange) onViewChange(next); },
    onClearRequest: () => { void clearDraft(); },
    onChange: (next) => { draft.html = next.html; draft.images = next.images; },
    revokeOnDestroy: false,
  });
  function setOpen(value) {
    open = Boolean(value);
    draft.open = open;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) requestAnimationFrame(() => { try { editor.focus(); } catch { /* ignore */ } });
  }

  async function clearDraft() {
    if (!editor.hasContent()) return;
    const ok = await openConfirm({
      title: '清空笔记',
      message: '要清空这道题的笔记吗？',
      detail: '文字和图片都会被移除；题目和其他内容不受影响。',
      confirmLabel: '清空笔记',
      danger: true,
      initialFocus: '.btn-ghost',
    });
    if (!ok) return;
    editor.clear();
    draftsync();
    setOpen(false);
  }

  function draftsync() {
    const next = editor.getDraft();
    draft.html = next.html;
    draft.images = next.images;
  }

  toggle.addEventListener('click', () => setOpen(!open));
  if (open && initialHasContent) {
    // The editor already holds the draft; no need to steal focus just for a saved draft.
  }

  return {
    root,
    editor,
    isOpen: () => open,
    getDraft() { draftsync(); return { open, html: draft.html, images: draft.images }; },
    focus() { try { editor.focus(); } catch { /* ignore */ } },
    setOpen,
    destroy() {
      draftsync();
      editor.destroy({ revokeNew: false });
      container.replaceChildren();
    },
  };
}

function messageOf(err) { return err?.message || '操作没有成功，请稍后重试。'; }
function errToast(err) { toast(messageOf(err), err?.code === 'COST_LIMIT' ? 'info' : 'error', 4800); }
