/**
 * Browser regression for per-question notes. DEV/TEST ONLY.
 *
 * Run against a freshly seeded synthetic preview root, for example:
 *   node scripts/seed-preview.mjs tests/.tmp-notes-e2e --force
 *   $env:APP_ROOT = (Resolve-Path 'tests/.tmp-notes-e2e').Path
 *   $env:PORT = '47824'; node app/server/main.mjs
 *   $env:TEST_URL = 'http://127.0.0.1:47824/'; node tests/e2e-notes.mjs
 *
 * It never targets the daily D:\错题系统 folder or its data.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47824/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-notes'), port: 9344, width: 1920, height: 1080 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
function check(name, cond, detail = '') {
  if (!cond) throw new Error(`CHECK FAILED: ${name}${detail ? ' — ' + detail : ''}`);
  checks.push(name);
  console.log('  ok -', name);
}
const fixture = (name) => fs.readFileSync(path.resolve('tests/fixtures', name)).toString('base64');
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function api(method, urlPath, body) {
  return browser.evaluate(`(async () => {
    const token = document.querySelector('meta[name="local-token"]').content;
    const res = await fetch(${JSON.stringify(urlPath)}, {
      method: ${JSON.stringify(method)},
      headers: { 'X-Local-Token': token${body === undefined ? '' : ", 'Content-Type': 'application/json'"} },
      ${body === undefined ? '' : `body: ${JSON.stringify(JSON.stringify(body))},`}
    });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  })()`);
}

async function realClick(expression, label = expression) {
  const rect = await browser.evaluate(`(() => { const el = ${expression}; if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
  if (!rect || !rect.w || !rect.h) throw new Error(`realClick: element not visible: ${label}`);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(150);
}

async function pressKey(key, code, vk, modifiers = 0) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(120);
}

async function caretEnd(editorExpression = "document.querySelector('.note-content-editor')") {
  await browser.evaluate(`(() => {
    const el = ${editorExpression}; el.focus();
    const range = document.createRange(); range.selectNodeContents(el); range.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); return true;
  })()`);
}

async function noteInputFiles(files, inputExpression = "document.querySelector('.note-file-input')") {
  const payload = files.map((f) => ({ name: f.name, type: f.type, b64: f.b64 }));
  await browser.evaluate(`(() => {
    const dt = new DataTransfer();
    for (const f of ${JSON.stringify(payload)}) {
      const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
      dt.items.add(new File([bytes], f.name, { type: f.type }));
    }
    const input = ${inputExpression};
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
}

async function pasteNote({ text = '', html = '', image = null } = {}) {
  await caretEnd();
  const payload = JSON.stringify({ text, html, image: image ? { name: image.name, type: image.type, b64: image.b64 } : null });
  await browser.evaluate(`(() => {
    const p = ${payload};
    const dt = new DataTransfer();
    if (p.text) dt.setData('text/plain', p.text);
    if (p.html) dt.setData('text/html', p.html);
    if (p.image) { const bytes = Uint8Array.from(atob(p.image.b64), (c) => c.charCodeAt(0)); dt.items.add(new File([bytes], p.image.name, { type: p.image.type })); }
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: dt });
    document.querySelector('.note-content-editor').dispatchEvent(ev);
    return true;
  })()`);
  await sleep(350);
}

async function waitNoModal() { await browser.waitFor("!document.querySelector('.modal-layer')", { label: 'no modal' }); }
async function waitNoteClosed() { await browser.waitFor("document.querySelector('#today-note-side')?.hidden === true && !document.querySelector('.note-panel')", { label: 'today note closed' }); }
async function waitReadView() { await browser.waitFor("document.querySelector('.note-panel .note-rich') && !document.querySelector('.note-content-editor')", { label: 'note read view', timeout: 15000 }); }
async function clearToasts() { await browser.evaluate("document.querySelectorAll('.toast').forEach((t) => t.remove()); true"); await sleep(80); }

const cardIds = () => browser.evaluate("[...document.querySelectorAll('#bank-list .question-card')].map((c) => c.dataset.questionId)");

let sid = '';
let qid = '';
let recycleStart = 0;
try {
  await browser.waitFor("document.querySelector('.today-view') && document.querySelector('#sidebar')?.textContent.includes('演示科目')", { label: 'seeded boot', timeout: 20000 });
  await browser.waitFor("document.querySelector('.today-question-layout')", { label: 'current question' });
  sid = (await api('GET', '/api/bootstrap')).data.lastSubjectId;
  qid = (await api('GET', `/api/subjects/${sid}/today`)).data.current.question.id;
  check('fresh seeded question has no note yet', (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note.exists === false);
  recycleStart = (await api('GET', `/api/subjects/${sid}/recycle`)).data.count;

  /* ---------- today: edit, format, save ---------- */
  console.log('today note: editor, shortcuts, save');
  await realClick("document.querySelector('[data-action=\"note\"]')", 'note button');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'empty note editor' });
  check('empty note opens directly in edit mode and is focused', await browser.evaluate("document.activeElement === document.querySelector('.note-content-editor')"));
  check('toolbar only has bold, underline and clear', await browser.evaluate("[...document.querySelectorAll('.note-editor-toolbar button')].map((b) => b.dataset.noteFormat || (b.hasAttribute('data-note-clear') ? 'clear' : '?')).join(',') === 'bold,underline,clear'"));
  await browser.send('Input.insertText', { text: '第一行' });
  await pressKey('b', 'KeyB', 66, 2);
  await browser.send('Input.insertText', { text: '加粗' });
  await pressKey('b', 'KeyB', 66, 2);
  await pressKey('Enter', 'Enter', 13);
  await browser.send('Input.insertText', { text: '第二行' });
  await pressKey('u', 'KeyU', 85, 2);
  await browser.send('Input.insertText', { text: '下划线' });
  await pressKey('u', 'KeyU', 85, 2);
  await sleep(150);
  const typedInfo = await browser.evaluate(`(() => {
    const el = document.querySelector('.note-content-editor');
    return {
      html: el.innerHTML,
      bold: [...el.querySelectorAll('b')].some((b) => b.textContent.includes('加粗')),
      underline: [...el.querySelectorAll('u')].some((u) => u.textContent.includes('下划线')),
      lineBreak: /<br\\s*\\/?>|\\n/.test(el.innerHTML),
    };
  })()`);
  check('keyboard editing stores bold, underline and line breaks', typedInfo.bold && typedInfo.underline && typedInfo.lineBreak, typedInfo.html);
  await realClick("document.querySelector('.note-panel [data-note-action=\"save\"]')", 'save note');
  await waitReadView();
  let note = (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note;
  console.log('  saved html:', note.html);
  check('save keeps the panel open in read mode', await browser.evaluate("Boolean(document.querySelector('.note-panel .note-rich')) && Boolean(document.querySelector('.note-panel [data-note-action=\"edit\"]'))"));
  check('server note only keeps b/u/br and contains the text', note.exists && !/<(?!\/?(?:b|u|br)\b)[a-z]/i.test(note.html) && ['第一行', '加粗', '第二行', '下划线'].every((t) => note.text.includes(t)), note.html);
  check('read view renders bold and underline', await browser.evaluate("Number(getComputedStyle(document.querySelector('.note-rich b')).fontWeight) >= 700 && getComputedStyle(document.querySelector('.note-rich u')).textDecorationLine.includes('underline')"));

  /* ---------- multiline paste keeps breaks and drops foreign HTML ---------- */
  console.log('today note: multiline paste');
  await realClick("document.querySelector('.note-panel [data-note-action=\"edit\"]')", 'edit note');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'editor for paste' });
  await pasteNote({
    text: '粘贴第一行\n粘贴第二行',
    html: '<h1>外部标题</h1><img src="x" onerror="window.__notePasteXss=1"><script>window.__notePasteXss=2</script>',
  });
  const pasted = await browser.evaluate("document.querySelector('.note-content-editor').innerHTML");
  check('multiline paste uses explicit breaks, not div blocks', !/<div/i.test(pasted) && /粘贴第一行(?:<br\s*\/?>|\n)粘贴第二行/.test(pasted), pasted);
  check('paste ignores external HTML and scripts', !/外部标题|onerror|<img|<script/i.test(pasted) && (await browser.evaluate('window.__notePasteXss')) === undefined, pasted);
  await realClick("document.querySelector('.note-panel [data-note-action=\"save\"]')", 'save pasted text');
  await waitReadView();
  note = (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note;
  check('saved multiline paste keeps both lines separated by <br>', /粘贴第一行<br>粘贴第二行/.test(note.html), note.html);

  /* ---------- unsaved guards ---------- */
  console.log('today note: unsaved guards');
  await realClick("document.querySelector('.note-panel [data-note-action=\"edit\"]')", 'edit for guard');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'editor for guard' });
  await caretEnd();
  await browser.send('Input.insertText', { text: '临时修改' });
  await sleep(120);
  check('beforeunload is blocked while the note is dirty', await browser.evaluate("(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()"));
  await realClick("document.querySelector('.note-panel [data-note-action=\"close\"]')", 'close dirty note');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '笔记还没有保存'", { label: 'unsaved modal' });
  check('unsaved prompt offers save, discard, keep editing', await browser.evaluate("[...document.querySelectorAll('[data-note-leave]')].map((b) => b.textContent.trim()).join(',') === '继续编辑,放弃修改,保存'"));
  await realClick("document.querySelector('[data-note-leave=\"cancel\"]')", 'keep editing');
  await waitNoModal();
  check('continue editing keeps the draft', await browser.evaluate("document.querySelector('.note-content-editor')?.textContent.includes('临时修改')"));
  await realClick("document.querySelector('.note-panel [data-note-action=\"close\"]')", 'close dirty note again');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '笔记还没有保存'");
  await realClick("document.querySelector('[data-note-leave=\"discard\"]')", 'discard note changes');
  await waitNoteClosed();
  await waitNoModal();
  note = (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note;
  check('discard leaves the saved note unchanged', !note.text.includes('临时修改'));
  check('beforeunload is released after leaving the editor', await browser.evaluate("(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()") === false);

  /* ---------- note images ---------- */
  console.log('today note: images, view switch, drag sort, lightbox');
  await realClick("document.querySelector('[data-action=\"note\"]')", 'reopen note');
  await browser.waitFor("document.querySelector('.note-panel .note-rich')", { label: 'read view again' });
  await realClick("document.querySelector('.note-panel [data-note-action=\"edit\"]')", 'edit for images');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'editor for images' });
  await noteInputFiles([
    { name: 'note-a.png', type: 'image/png', b64: fixture('demo-01.png') },
    { name: 'note-b.png', type: 'image/png', b64: fixture('demo-02.png') },
  ]);
  await browser.waitFor("document.querySelectorAll('.note-gallery-item[data-note-image-index]').length === 2", { label: 'two note images' });
  check('two images default to a one-column list', await browser.evaluate("document.querySelector('.note-gallery')?.classList.contains('is-list') && getComputedStyle(document.querySelector('.note-gallery')).gridTemplateColumns.trim().split(/\\s+/).length === 1"));
  await realClick("document.querySelector('[data-note-gallery-view=\"grid\"]')", 'grid view');
  await browser.waitFor("document.querySelector('.note-gallery')?.classList.contains('is-grid')", { label: 'grid view' });
  check('grid uses two columns and contain sizing', await browser.evaluate("getComputedStyle(document.querySelector('.note-gallery')).gridTemplateColumns.trim().split(/\\s+/).length === 2 && getComputedStyle(document.querySelector('.note-gallery-item img')).objectFit === 'contain'"));
  const beforeDrag = await browser.evaluate("[...document.querySelectorAll('.note-gallery-item img')].map((im) => im.src)");
  await browser.evaluate(`(() => {
    const tiles = [...document.querySelectorAll('.note-gallery-item[data-note-image-index]')];
    const dt = new DataTransfer();
    tiles[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = tiles[1].getBoundingClientRect();
    tiles[1].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 4, clientY: r.top + r.height / 2 }));
    tiles[1].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 4, clientY: r.top + r.height / 2 }));
    tiles[0].dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(250);
  const afterDrag = await browser.evaluate("[...document.querySelectorAll('.note-gallery-item img')].map((im) => im.src)");
  check('dragging the first image after the second reorders them', afterDrag[0] === beforeDrag[1] && afterDrag[1] === beforeDrag[0]);
  await pasteNote({ image: { name: 'note-c.png', type: 'image/png', b64: fixture('demo-03.png') } });
  await browser.waitFor("document.querySelectorAll('.note-gallery-item[data-note-image-index]').length === 3", { label: 'pasted image added' });
  check('pasting an image adds a third image without inserting text', (await browser.evaluate("document.querySelectorAll('.note-gallery-item').length")) === 3 && !(await browser.evaluate("document.querySelector('.note-content-editor').textContent.includes('note-c')")));
  await realClick("document.querySelector('.note-panel [data-note-action=\"save\"]')", 'save note with images');
  await waitReadView();
  await browser.waitFor("document.querySelectorAll('.note-read .note-gallery-item img').length === 3", { label: 'read view images' });
  note = (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note;
  check('three note images and the formatted text are saved', note.exists && note.images.length === 3 && note.text.includes('粘贴第一行'));
  await browser.waitFor("[...document.querySelectorAll('.note-read .note-gallery-item img')].every((im) => im.complete && im.naturalWidth > 0)", { label: 'note images load' });
  await realClick("document.querySelector('.note-read .note-gallery-item')", 'open note image preview');
  await browser.waitFor("document.querySelector('.lightbox-layer')", { label: 'lightbox open' });
  check('note image lightbox uses the note preview label', await browser.evaluate("document.querySelector('.lightbox-img')?.alt.startsWith('笔记图片预览') && !document.querySelector('.lightbox-img')?.alt.includes('题目图片')"));
  await pressKey('Escape', 'Escape', 27);
  await browser.waitFor("!document.querySelector('.lightbox-layer')", { label: 'lightbox closed by Escape' });
  check('Escape closes the lightbox but leaves the note panel open', await browser.evaluate("Boolean(document.querySelector('.note-panel .note-rich'))"));
  await realClick("document.querySelector('.note-read [data-note-gallery-view=\"list\"]')", 'list view');
  await browser.waitFor("document.querySelector('.note-read .note-gallery')?.classList.contains('is-list')", { label: 'list view' });

  /* ---------- clear with confirmation and Escape regression ---------- */
  console.log('today note: clear confirmation and Escape isolation');
  await realClick("document.querySelector('.note-panel [data-note-action=\"edit\"]')", 'edit before clear');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'editor before clear' });
  await realClick("document.querySelector('[data-note-clear]')", 'trash icon');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '清空笔记'", { label: 'clear confirm' });
  await pressKey('Escape', 'Escape', 27);
  await browser.waitFor("!document.querySelector('.modal-layer')", { label: 'clear confirm closed by Escape' });
  await sleep(200);
  check('Escape on the confirm dialog does not close the note editor', await browser.evaluate("Boolean(document.querySelector('.note-content-editor')) && !document.querySelector('.modal-layer') && !document.querySelector('.note-panel')?.textContent.includes('笔记还没有保存')"));
  await realClick("document.querySelector('[data-note-clear]')", 'trash icon again');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '清空笔记'", { label: 'clear confirm again' });
  await realClick("document.querySelector('.modal-layer [data-ok]')", 'confirm clear');
  await waitNoteClosed();
  check('confirming clear removes the note and exits editing', (await api('GET', `/api/subjects/${sid}/questions/${qid}/note`)).data.note.exists === false);
  check('cleared note images go to the recycle bin', (await api('GET', `/api/subjects/${sid}/recycle`)).data.count === recycleStart + 3);
  const health = (await api('GET', '/api/health')).data;
  check('health check is clean after recycling note images', health.ok === true && health.summary.warnings === 0 && health.summary.errors === 0, JSON.stringify(health.summary));

  /* ---------- bank: icon, drawer, detail isolation, search and sorting ---------- */
  console.log('bank: note icon, drawer, search and sort');
  await realClick("document.querySelector('.nav-item[data-href=\"#/bank\"]')", 'bank nav');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length === 6", { label: 'six seeded cards', timeout: 15000 });
  await browser.waitFor("!document.querySelector('.bank-loading')", { label: 'bank loaded' });
  check('every bank card has a note icon', await browser.evaluate("document.querySelectorAll('#bank-list .question-card [data-note-open]').length === 6 && document.querySelectorAll('#bank-list [data-note-open].has-note').length === 0"));
  const targetId = (await cardIds())[0];
  await realClick(`document.querySelector('.question-card[data-question-id="${targetId}"] [data-note-open]')`, 'bank note icon');
  await browser.waitFor("document.querySelector('.note-drawer .note-content-editor')", { label: 'bank drawer editor', timeout: 15000 });
  check('note icon opens the drawer without opening the detail modal', await browser.evaluate("Boolean(document.querySelector('.note-drawer .note-panel')) && !document.querySelector('.modal-layer')"));
  await browser.evaluate("document.querySelector('.note-drawer .note-content-editor').focus(); true");
  await browser.send('Input.insertText', { text: '浏览器笔记关键词' });
  await sleep(150);
  await realClick("document.querySelector('.note-drawer [data-note-action=\"save\"]')", 'save drawer note');
  await browser.waitFor("document.querySelector('.note-drawer .note-rich') && !document.querySelector('.note-drawer .note-content-editor')", { label: 'drawer read view', timeout: 15000 });
  check('saved bank note makes the card icon blue', await browser.evaluate(`Boolean(document.querySelector('.question-card[data-question-id="${targetId}"] [data-note-open].has-note'))`));
  await realClick("document.querySelector('.note-drawer [data-note-action=\"open-question\"]')", 'open question from drawer');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '题目详情'", { label: 'question detail', timeout: 15000 });
  check('view-question closes the drawer; detail modal has no note entry', await browser.evaluate("!document.querySelector('.note-drawer-layer') && !document.querySelector('.modal-layer [data-note-action]') && !document.querySelector('.modal-layer .note-panel')"));
  await realClick("document.querySelector('.modal-layer [data-modal-close]')", 'close detail');
  await waitNoModal();
  await browser.waitFor("!document.querySelector('.bank-loading') && document.querySelectorAll('#bank-list .question-card').length === 6", { label: 'bank reloaded' });
  await browser.setValue('#bank-search', '浏览器笔记关键词');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length === 1 && Boolean(document.querySelector('.question-card-note-match mark'))", { label: 'note search result', timeout: 15000 });
  check('bank search finds note text and highlights the keyword', await browser.evaluate("document.querySelector('.question-card-note-match mark')?.textContent === '浏览器笔记关键词'"));
  await browser.setValue('#bank-search', '张宇1000题');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length === 2 && !document.querySelector('.bank-loading')", { label: 'source search', timeout: 15000 });
  check('source-only matches do not show a note snippet', await browser.evaluate("document.querySelectorAll('.question-card-note-match').length === 0"));
  await browser.setValue('#bank-search', '');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length === 6", { label: 'search cleared', timeout: 15000 });
  const uploadOrder = (await api('GET', `/api/subjects/${sid}/questions?sort=recent_upload`)).data.items.map((q) => q.id);
  await realClick("document.querySelector('[data-bank-sort=\"recent_upload\"]')", 'sort recent upload');
  await browser.waitFor("document.querySelector('#bank-summary')?.textContent.includes('最近上传') && !document.querySelector('.bank-loading')", { label: 'recent upload order', timeout: 15000 });
  await sleep(250);
  check('recent-upload sort reorders cards and persists in settings', (await cardIds()).join() === uploadOrder.join() && (await api('GET', '/api/bootstrap')).data.settings.question_sort === 'recent_upload');
  await browser.send('Page.reload');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length === 6", { label: 'bank reload after sort', timeout: 20000 });
  await browser.waitFor("!document.querySelector('.bank-loading')", { label: 'bank loaded after reload' });
  check('sort preference survives reload', await browser.evaluate("document.querySelector('[data-bank-sort=\"recent_upload\"]')?.classList.contains('is-active') === true && document.querySelector('#bank-summary')?.textContent.includes('最近上传')"));

  /* ---------- upload page composer ---------- */
  console.log('upload: collapsed note composer saved with the question');
  await realClick("document.querySelector('.upload-cta')", 'upload CTA');
  await browser.waitFor("document.querySelector('#upload-source') && document.querySelector('#upload-note-composer [data-note-composer-toggle]')", { label: 'upload page', timeout: 15000 });
  check('upload note composer is collapsed by default and labeled 添加笔记（可选）', await browser.evaluate("document.querySelector('#upload-note-composer [data-note-composer-toggle]').getAttribute('aria-expanded') === 'false' && document.querySelector('#upload-note-composer .note-composer-body').hidden === true && document.querySelector('#upload-note-composer [data-note-composer-toggle]').textContent.includes('添加笔记（可选）')"));
  await browser.setValue('#upload-source', '【E2E】带笔记的上传题');
  await browser.setValue('#upload-reason', '浏览器回归测试：验证上传题目时一起保存笔记。');
  await browser.click('#upload-main-pick');
  await browser.waitFor("document.querySelector('.picker-tree')", { label: 'category picker' });
  await browser.clickText('.picker-row', '导数定义');
  await browser.waitFor("!document.querySelector('.picker-tree')", { label: 'category chosen' });
  await browser.setFile('#upload-files', path.resolve('tests/fixtures/demo-01.png'), 'image/png');
  await browser.waitFor("document.querySelectorAll('#upload-previews .preview-item').length === 1", { label: 'question image preview' });
  await realClick("document.querySelector('#upload-note-composer [data-note-composer-toggle]')", 'expand composer');
  await browser.waitFor("document.querySelector('#upload-note-composer .note-composer-body:not([hidden]) .note-content-editor')", { label: 'composer expanded' });
  await sleep(250);
  check('expanded upload composer reuses the note editor', await browser.evaluate("document.activeElement === document.querySelector('#upload-note-composer .note-content-editor') && document.querySelectorAll('#upload-note-composer .note-editor-toolbar button').length === 3"));
  await browser.send('Input.insertText', { text: '上传笔记正文' });
  await sleep(150);
  await noteInputFiles([{ name: 'upload-note.png', type: 'image/png', b64: TINY_PNG }], "document.querySelector('#upload-note-composer .note-file-input')");
  await browser.waitFor("document.querySelectorAll('#upload-note-composer .note-gallery-item').length === 1", { label: 'composer image added' });
  await clearToasts();
  await realClick("document.querySelector('#upload-save')", 'save upload');
  await browser.waitFor("[...document.querySelectorAll('.toast .toast-text')].some((t) => t.textContent.includes('错题已保存'))", { label: 'upload saved toast', timeout: 20000 });
  await browser.waitFor("document.querySelector('#upload-source')?.value === '' && document.querySelector('#upload-note-composer [data-note-composer-toggle]')?.getAttribute('aria-expanded') === 'false'", { label: 'upload form reset', timeout: 20000 });
  const items = (await api('GET', `/api/subjects/${sid}/questions?sort=recent_upload`)).data.items;
  const uploaded = items.find((q) => q.source === '【E2E】带笔记的上传题');
  check('uploaded question is listed with a note flag', Boolean(uploaded) && uploaded.hasNote === true);
  const uploadedNote = uploaded ? (await api('GET', `/api/subjects/${sid}/questions/${uploaded.id}/note`)).data.note : null;
  check('upload saved the note text and image with the question', Boolean(uploadedNote?.exists) && uploadedNote.text.includes('上传笔记正文') && uploadedNote.images.length === 1, JSON.stringify(uploadedNote && { text: uploadedNote.text, images: uploadedNote.images.length }));
  check('upload composer collapses again after saving', await browser.evaluate("document.querySelector('#upload-note-composer .note-composer-body').hidden === true"));

  /* ---------- responsive ---------- */
  console.log('responsive: note layout at 1024 and 390');
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await realClick("document.querySelector('.nav-item[data-href=\"#/today\"]')", 'today at 1024');
  await browser.waitFor("document.querySelector('.today-question-layout')", { label: 'today at 1024', timeout: 15000 });
  await realClick("document.querySelector('[data-action=\"note\"]')", 'note at 1024');
  await browser.waitFor("document.querySelector('.note-content-editor')", { label: 'note editor at 1024', timeout: 15000 });
  check('at 1024px the note panel stacks below the question without horizontal overflow', await browser.evaluate("getComputedStyle(document.querySelector('.today-question-layout')).flexDirection === 'column' && document.documentElement.scrollWidth <= innerWidth && document.querySelector('#main').scrollWidth <= document.querySelector('#main').clientWidth + 1"));
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  check('at 390px the stacked note layout still has no horizontal overflow', await browser.evaluate("getComputedStyle(document.querySelector('.today-question-layout')).flexDirection === 'column' && document.documentElement.scrollWidth <= innerWidth && document.querySelector('#main').scrollWidth <= document.querySelector('#main').clientWidth + 1"));
  check('at 390px the note and done buttons remain inside the viewport', await browser.evaluate("(() => { const r = document.querySelector('.today-actions').getBoundingClientRect(); return r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; })()"));

  console.log(`\nNOTE E2E OK: ${checks.length} checks passed. Console errors:`, JSON.stringify(browser.errors));
  assert.deepEqual(browser.errors, []);
} catch (err) {
  console.error('NOTE E2E FAILED:', err.stack || err.message);
  console.log('console errors:', JSON.stringify(browser.errors, null, 2));
  try { await browser.screenshot(path.resolve('tests/shots/notes-e2e-failed.png')); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await browser.close();
}
