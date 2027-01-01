import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { startApp } from '../app/server/server.mjs';
import { createLogger } from '../app/server/logging.mjs';
import { ensureRootLayout, readApiKey } from '../app/server/settings.mjs';
import { createQuestion } from '../app/server/questions.mjs';
import { readZip } from '../app/server/archive.mjs';
import { listBackups } from '../app/server/backups.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const TOKEN = 'c'.repeat(64);
const BASE = path.resolve('tests', '.tmp-api-tests');
let seq = 0;
const TREE = '- 高等数学\n  - 极限\n    - 重要极限\n  - 一元函数微分学\n    - 导数定义\n- 线性代数\n  - 矩阵\n    - 矩阵的逆\n';
const TREE2 = '- 高数\n  - 导数';

async function startTestRoot() {
  fs.mkdirSync(BASE, { recursive: true });
  const root = path.join(BASE, `api-${process.pid}-${Date.now()}-${++seq}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  ensureRootLayout(root);
  const logger = createLogger(path.join(root, 'logs'), { silent: true });
  const app = await startApp({ root, port: 0, token: TOKEN, logger, exitOnShutdown: false });
  const base = `http://127.0.0.1:${app.port}`;
  async function req(method, urlPath, { body, form, raw, headers = {}, auth = true, origin = true } = {}) {
    const h = { ...headers };
    if (auth) h['X-Local-Token'] = TOKEN;
    if (origin && method !== 'GET') h.Origin = base;
    let payload;
    if (form !== undefined) payload = form;
    else if (raw !== undefined) payload = raw;
    else if (body !== undefined) { h['Content-Type'] = h['Content-Type'] || 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + urlPath, { method, headers: h, body: payload });
    return res;
  }
  async function json(method, urlPath, options) {
    const res = await req(method, urlPath, options);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  return { app, root, base, req, json };
}
function cleanup(t) { fs.rmSync(t.root, { recursive: true, force: true }); }

test('security shell: local host, session token, origin, cookie image, headers and static traversal', async () => {
  const t = await startTestRoot();
  try {
    const ping = await fetch(`${t.base}/api/ping`);
    assert.equal(ping.status, 200);
    assert.equal((await ping.json()).ok, true);
    // API without token
    assert.equal((await fetch(`${t.base}/api/bootstrap`)).status, 401);
    assert.equal((await t.req('GET', '/api/bootstrap', { auth: false })).status, 401);
    // Wrong token
    const wrong = await t.req('GET', '/api/bootstrap', { auth: false, headers: { 'X-Local-Token': 'x'.repeat(64) } });
    assert.equal(wrong.status, 401);
    // Bad Origin on a state-changing request
    const badOrigin = await t.req('POST', '/api/subjects', { body: { name: 'X', treeText: TREE }, origin: false, headers: { Origin: 'http://evil.example' } });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, 'ORIGIN_FORBIDDEN');
    // Missing Origin on POST is rejected too
    const noOrigin = await t.json('POST', '/api/subjects', { body: { name: 'X', treeText: TREE }, origin: false });
    assert.equal(noOrigin.status, 403);
    // Bad Host header (simulating DNS rebinding) is rejected.
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: t.app.port, path: '/api/ping', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(badHost, 403);
    // Static page carries CSP/session cookie but never the API key (none exists at this point).
    const index = await fetch(`${t.base}/`);
    const html = await index.text();
    assert.match(html, /name="local-token" content="[a-f0-9]{64}"/);
    const csp = index.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.equal(index.headers.get('access-control-allow-origin'), null);
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    const cookies = index.headers.getSetCookie();
    assert.ok(cookies.some((c) => /app_session=[a-f0-9]{64}/.test(c) && /HttpOnly/.test(c) && /SameSite=Strict/.test(c)));
    // Path traversal cannot read data even with a valid host.
    const trav = await fetch(`${t.base}/..%2f..%2fdata%2fsettings.json`);
    assert.equal(trav.status, 404);
    // Cookie alone cannot call JSON APIs, only image GET.
    const cookie = cookies.find((c) => c.startsWith('app_session=')).split(';')[0];
    assert.equal((await fetch(`${t.base}/api/bootstrap`, { headers: { Cookie: cookie } })).status, 401);
  } finally { await t.app.close(); cleanup(t); }
});

test('subject, upload, draw, feedback, edit and undo over HTTP', async () => {
  const t = await startTestRoot();
  try {
    // Tree preview rejects bad indentation with a line number.
    const preview = await t.json('POST', '/api/tree/preview', { body: { text: '- 高数\n    - 跳级' } });
    assert.equal(preview.status, 400);
    assert.equal(preview.data.code, 'TREE_INDENT_JUMP');
    assert.equal(preview.data.details.line, 2);

    const created = await t.json('POST', '/api/subjects', { body: { name: 'API科目', treeText: TREE } });
    assert.equal(created.status, 200);
    const sid = created.data.subject.id;
    const dup = await t.json('POST', '/api/subjects', { body: { name: 'API科目', treeText: TREE } });
    assert.equal(dup.status, 400);
    assert.equal(dup.data.code, 'SUBJECT_NAME_DUPLICATE');

    // Upload a new question via multipart.
    const form = new FormData();
    form.append('meta', JSON.stringify({
      source: 'API 来源 P1', errorReason: '完全没思路', mainCategory: ['高等数学', '一元函数微分学', '导数定义'],
      auxTags: [['线性代数', '矩阵', '矩阵的逆']], weightTenths: 50,
    }));
    form.append('images', new Blob([PNG], { type: 'image/png' }), 'q.png');
    const uploaded = await t.json('POST', `/api/subjects/${sid}/questions`, { form });
    assert.equal(uploaded.status, 200);
    const q = uploaded.data.question;
    assert.equal(q.status.label, '明天才可抽');
    assert.equal(q.weightTenths, 50);
    assert.equal(q.images.length, 1);
    assert.equal(q.images[0].url, `/api/subjects/${sid}/images/${q.images[0].fileName}`);
    const imgUrl = q.images[0].url;
    // Image can be fetched with session cookie (as <img> does).
    const idx = await fetch(`${t.base}/`);
    const cookie = idx.headers.getSetCookie().find((c) => c.startsWith('app_session=')).split(';')[0];
    const imgRes = await fetch(`${t.base}${imgUrl}`, { headers: { Cookie: cookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${t.base}${imgUrl}`)).status, 401, 'image needs token or session cookie');
    // Invalid image type is refused.
    const badForm = new FormData();
    badForm.append('meta', JSON.stringify({ source: 'bad', errorReason: 'bad', mainCategory: ['高等数学', '一元函数微分学', '导数定义'], auxTags: [], weightTenths: 50 }));
    badForm.append('images', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'fake.png');
    const badUpload = await t.json('POST', `/api/subjects/${sid}/questions`, { form: badForm });
    assert.equal(badUpload.status, 400);
    assert.equal(badUpload.data.code, 'IMAGE_TYPE_INVALID');
    // Search and filter.
    const search = await t.json('GET', `/api/subjects/${sid}/questions?q=${encodeURIComponent('API')}`);
    assert.equal(search.data.total, 1);
    const noMatch = await t.json('GET', `/api/subjects/${sid}/questions?q=${encodeURIComponent('不存在')}`);
    assert.equal(noMatch.data.total, 0);
    const filter = await t.json('GET', `/api/subjects/${sid}/questions?mainCategory=${encodeURIComponent(JSON.stringify(['高等数学', '一元函数微分学', '导数定义']))}`);
    assert.equal(filter.data.total, 1);
    // Question edit and image add/remove endpoints.
    const edited = await t.json('PATCH', `/api/subjects/${sid}/questions/${q.id}`, { body: { source: '改过的来源', weightTenths: 66 } });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.question.weightTenths, 66);
    assert.equal(edited.data.question.undoable, true);
    assert.equal((await t.json('PATCH', `/api/subjects/${sid}/questions/${q.id}`, { body: { weightTenths: 101 } })).status, 400);

    // Seed a question whose upload date is yesterday so the real "today" API can draw it.
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1); yesterday.setHours(12, 0, 0, 0);
    const old = createQuestion(t.root, sid, {
      source: '昨天的题 P9', errorReason: '半会半不会', mainCategory: ['高等数学', '极限', '重要极限'], auxTags: [], weightTenths: 50,
      images: [{ buffer: PNG }], now: yesterday,
    });
    const today1 = await t.json('GET', `/api/subjects/${sid}/today`);
    assert.equal(today1.status, 200);
    assert.equal(today1.data.current.question.id, old.id);
    assert.equal(today1.data.current.draw.eligibleCount, 1);
    const done = await t.json('POST', `/api/subjects/${sid}/today/done`, { body: { drawId: today1.data.current.draw.id } });
    assert.equal(done.status, 200);
    assert.equal(done.data.doneCount, 1);
    const fb = await t.json('POST', `/api/subjects/${sid}/feedback`, { body: { items: [{ completionId: done.data.completion.id, state: 'ok', note: '' }] } });
    assert.equal(fb.status, 200);
    assert.equal(fb.data.aiStatus, 'not_configured');
    assert.equal(fb.data.items[0].newWeightTenths, 48);
    const detailOld = await t.json('GET', `/api/subjects/${sid}/questions/${old.id}`);
    assert.equal(detailOld.data.question.weightTenths, 48);
    assert.equal(detailOld.data.question.weightEvents[0].newTenths, 48);
    assert.equal(detailOld.data.question.undoable, true);
    const undone = await t.json('POST', `/api/subjects/${sid}/questions/${old.id}/undo-weight`);
    assert.equal(undone.data.question.weightTenths, 50);
    assert.equal(undone.data.question.undoable, false);
    assert.equal((await t.json('POST', `/api/subjects/${sid}/questions/${old.id}/undo-weight`)).status, 400);
    const review = await t.json('GET', `/api/subjects/${sid}/review`);
    assert.equal(review.data.pending.length, 0);
    assert.equal(review.data.todayItems.length, 1);
    // Add/remove image over HTTP.
    const imgForm = new FormData();
    imgForm.append('images', new Blob([PNG], { type: 'image/png' }), 'more.png');
    const with2 = await t.json('POST', `/api/subjects/${sid}/questions/${q.id}/images`, { form: imgForm });
    assert.equal(with2.status, 200);
    assert.equal(with2.data.question.images.length, 2);
    const delImg = await t.json('DELETE', `/api/subjects/${sid}/questions/${q.id}/images/${with2.data.question.images[0].id}`);
    assert.equal(delImg.status, 200);
    assert.equal(delImg.data.question.images.length, 1);
    const recycle = await t.json('GET', `/api/subjects/${sid}/recycle`);
    assert.equal(recycle.data.count, 1);
    // Delete requires confirm, then question disappears and record history is gone.
    assert.equal((await t.json('DELETE', `/api/subjects/${sid}/questions/${q.id}`, { body: {} })).status, 400);
    const deleted = await t.json('DELETE', `/api/subjects/${sid}/questions/${q.id}`, { body: { confirm: true } });
    assert.equal(deleted.status, 200);
    assert.equal((await t.json('GET', `/api/subjects/${sid}/questions/${q.id}`)).status, 404);
    const backups = await t.json('GET', `/api/subjects/${sid}/backups`);
    assert.ok(backups.data.backups.length > 0);
    // Tree import with questions: only append allowed.
    const treeNow = await t.json('GET', `/api/subjects/${sid}/tree`);
    const appendBad = await t.json('POST', `/api/subjects/${sid}/tree`, { body: { text: '- 高等数学\n  - 极限\n    - 重要极限\n  - 一元函数微分学\n    - 导数定义\n- 线性代数\n  - 矩阵\n' } });
    assert.equal(appendBad.status, 400);
    assert.equal(appendBad.data.code, 'TREE_APPEND_ONLY');
    const appendOk = await t.json('POST', `/api/subjects/${sid}/tree`, { body: { text: `${treeNow.data.markdown}- 新根\n` } });
    assert.equal(appendOk.status, 200);
    // Subject rename and target.
    const renamed = await t.json('PATCH', `/api/subjects/${sid}`, { body: { name: 'API科目改名', daily_target: 3 } });
    assert.equal(renamed.data.subject.name, 'API科目改名');
    assert.equal(renamed.data.subject.daily_target, 3);
    // Subject-scoped isolation period: saved, exposed to the settings page, and validated.
    const isoSet = await t.json('PATCH', `/api/subjects/${sid}`, { body: { isolation_days: 0 } });
    assert.equal(isoSet.status, 200);
    assert.equal(isoSet.data.subject.isolation_days, 0);
    const bootIso = await t.json('GET', '/api/bootstrap');
    assert.equal(bootIso.data.subjects.find((s) => s.id === sid).isolationDays, 0);
    for (const bad of [-1, 31, 1.5, '', null, true, 'abc']) {
      const badIso = await t.json('PATCH', `/api/subjects/${sid}`, { body: { isolation_days: bad } });
      assert.equal(badIso.status, 400, `isolation_days=${JSON.stringify(bad)}`);
      assert.equal(badIso.data.code, 'ISOLATION_DAYS_INVALID');
    }
    const isoRestored = await t.json('PATCH', `/api/subjects/${sid}`, { body: { isolation_days: 30 } });
    assert.equal(isoRestored.status, 200);
    assert.equal(isoRestored.data.subject.isolation_days, 30);
    // Health check API.
    const health = await t.json('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
  } finally { await t.app.close(); cleanup(t); }
});

test('API key handling, full package export/import and data isolation', async () => {
  const t = await startTestRoot();
  const dummy = 'sk-dummy-0123456789abcdef';
  try {
    const created = await t.json('POST', '/api/subjects', { body: { name: '包测试', treeText: TREE2 } });
    const sid = created.data.subject.id;
    const form = new FormData();
    form.append('meta', JSON.stringify({ source: '包来源', errorReason: '包错因', mainCategory: ['高数', '导数'], auxTags: [], weightTenths: 50 }));
    form.append('images', new Blob([PNG], { type: 'image/png' }), 'q.png');
    const up = await t.json('POST', `/api/subjects/${sid}/questions`, { form });
    assert.equal(up.status, 200);
    const q = up.data.question;
    // Save a dummy key; the response exposes only a masked hint.
    const saved = await t.json('POST', '/api/settings/api-key', { body: { apiKey: dummy } });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.settings.ai.configured, true);
    assert.equal(saved.data.settings.ai.hint, 'sk-****...cdef');
    assert.ok(!JSON.stringify(saved.data).includes(dummy));
    assert.equal(readApiKey(t.root), dummy);
    // Bootstrap and HTML never contain the key.
    const boot = await t.json('GET', '/api/bootstrap');
    assert.ok(!JSON.stringify(boot.data).includes(dummy));
    const html = await (await fetch(`${t.base}/`)).text();
    assert.ok(!html.includes(dummy));
    const logs = fs.readFileSync(path.join(t.root, 'logs', 'app.log'), 'utf8');
    assert.ok(!logs.includes(dummy));
    // Invalid key shape is rejected.
    const badKey = await t.json('POST', '/api/settings/api-key', { body: { apiKey: 'short' } });
    assert.equal(badKey.status, 400);
    // API config validation.
    const badUrl = await t.json('PATCH', '/api/settings', { body: { ai: { base_url: 'http://example.com' } } });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.data.code, 'AI_URL_INVALID');
    const goodCfg = await t.json('PATCH', '/api/settings', { body: { theme: 'light', backup_keep: 35 } });
    assert.equal(goodCfg.status, 200);
    assert.equal(goodCfg.data.settings.theme, 'light');
    assert.equal(goodCfg.data.settings.backup_keep, 35);
    // Single optional countdown: name/date validation, persistence and removal.
    const badCountdownDate = await t.json('PATCH', '/api/settings', { body: { countdown: { name: '考研初试', date: '2027-02-30' } } });
    assert.equal(badCountdownDate.status, 400);
    const badCountdownName = await t.json('PATCH', '/api/settings', { body: { countdown: { name: '   ', date: '2027-12-25' } } });
    assert.equal(badCountdownName.status, 400);
    const goodCountdown = await t.json('PATCH', '/api/settings', { body: { countdown: { name: '  考研初试  ', date: '2027-12-25' } } });
    assert.equal(goodCountdown.status, 200);
    assert.deepEqual(goodCountdown.data.settings.countdown, { name: '考研初试', date: '2027-12-25' });
    const viewPrefs = await t.json('PATCH', '/api/settings', { body: { question_sort: 'recent_upload', note_image_view: 'grid' } });
    assert.equal(viewPrefs.status, 200);
    assert.equal(viewPrefs.data.settings.question_sort, 'recent_upload');
    assert.equal(viewPrefs.data.settings.note_image_view, 'grid');
    // A question note is local, searchable, and travels inside the complete data package.
    const noteForm = new FormData();
    noteForm.append('html', '<b>独有笔记关键词</b><br><u>笔记第二行</u>');
    noteForm.append('imageOrder', JSON.stringify(['new:0']));
    noteForm.append('images', new Blob([PNG], { type: 'image/png' }), 'note.png');
    const savedNote = await t.json('PUT', `/api/subjects/${sid}/questions/${q.id}/note`, { form: noteForm });
    assert.equal(savedNote.status, 200);
    assert.equal(savedNote.data.note.exists, true);
    assert.equal(savedNote.data.note.html, '<b>独有笔记关键词</b><br><u>笔记第二行</u>');
    assert.equal(savedNote.data.note.images.length, 1);
    const noteSearch = await t.json('GET', `/api/subjects/${sid}/questions?q=${encodeURIComponent('独有笔记关键词')}`);
    assert.equal(noteSearch.status, 200);
    assert.equal(noteSearch.data.items.length, 1);
    assert.equal(noteSearch.data.items[0].hasNote, true);
    assert.match(noteSearch.data.items[0].noteSnippet, /独有笔记关键词/);
    // The complete package carries the per-subject isolation setting in meta.json.
    const isoPackage = await t.json('PATCH', `/api/subjects/${sid}`, { body: { isolation_days: 7 } });
    assert.equal(isoPackage.status, 200);
    // Export a complete package; it must not contain secrets or the key.
    const exported = await t.json('POST', '/api/packages/export');
    assert.equal(exported.status, 200);
    const zipRes = await t.req('GET', `/api/packages/exports/${encodeURIComponent(exported.data.fileName)}`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const entries = readZip(zipBuf);
    const names = entries.map((e) => e.name);
    assert.ok(names.includes('manifest.json'));
    assert.ok(names.includes('data/settings.json'));
    assert.ok(names.some((n) => n.startsWith('data/subjects/') && n.endsWith('/wrongbook.db')));
    assert.ok(names.some((n) => n.includes('/images/') && n.endsWith('.png')));
    assert.ok(names.filter((n) => n.includes('/images/') && n.endsWith('.png')).length >= 2, 'complete package includes note images too');
    assert.ok(!names.some((n) => /secret|api[_-]?key/i.test(n)));
    assert.ok(!entries.some((e) => e.data.includes(Buffer.from(dummy))));
    // Add a second subject after export; import should replace it with the package snapshot.
    const second = await t.json('POST', '/api/subjects', { body: { name: '要被替换的科目', treeText: '- 新科目' } });
    assert.equal(second.status, 200);
    let before = await t.json('GET', '/api/bootstrap');
    assert.equal(before.data.subjects.length, 2);
    // Malformed upload is rejected without touching data.
    const bad = await t.json('POST', '/api/packages/import/analyze', { raw: Buffer.from('this is not a zip'), headers: { 'Content-Type': 'application/zip' } });
    assert.ok(bad.status >= 400);
    assert.equal((await t.json('GET', '/api/bootstrap')).data.subjects.length, 2);
    // Analyze valid package.
    const analyzed = await t.json('POST', '/api/packages/import/analyze', { raw: zipBuf, headers: { 'Content-Type': 'application/zip' } });
    assert.equal(analyzed.status, 200);
    assert.equal(analyzed.data.preview.counts.subjects, 1);
    assert.equal(analyzed.data.preview.counts.questions, 1);
    assert.equal(analyzed.data.preview.counts.notes, 1);
    assert.equal(analyzed.data.preview.counts.noteImages, 1);
    assert.equal(analyzed.data.preview.subjects[0].notes, 1);
    assert.equal(analyzed.data.preview.subjects[0].noteImages, 1);
    const importToken = analyzed.data.token;
    // Commit requires an explicit confirm; omitting it leaves data and token untouched.
    const noConfirm = await t.json('POST', '/api/packages/import/commit', { body: { token: importToken } });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.data.code, 'IMPORT_CONFIRM_REQUIRED');
    assert.equal((await t.json('GET', '/api/bootstrap')).data.subjects.length, 2);
    const committed = await t.json('POST', '/api/packages/import/commit', { body: { token: importToken, confirm: true } });
    assert.equal(committed.status, 200);
    assert.equal(committed.data.result.ok, true);
    assert.equal(readApiKey(t.root), dummy, 'import never overwrites the local API key');
    const after = await t.json('GET', '/api/bootstrap');
    assert.equal(after.data.subjects.length, 1);
    assert.equal(after.data.subjects[0].id, sid);
    assert.equal(after.data.subjects[0].name, '包测试');
    assert.equal(after.data.subjects[0].questionCount, 1);
    assert.equal(after.data.settings.theme, 'light');
    assert.equal(after.data.settings.ai.configured, true);
    assert.deepEqual(after.data.settings.countdown, { name: '考研初试', date: '2027-12-25' });
    assert.equal(after.data.settings.question_sort, 'recent_upload');
    assert.equal(after.data.settings.note_image_view, 'grid');
    assert.equal(after.data.subjects.find((s) => s.id === sid).isolationDays, 7);
    const afterNote = await t.json('GET', `/api/subjects/${sid}/questions/${q.id}/note`);
    assert.equal(afterNote.status, 200);
    assert.equal(afterNote.data.note.exists, true);
    assert.equal(afterNote.data.note.html, '<b>独有笔记关键词</b><br><u>笔记第二行</u>');
    assert.equal(afterNote.data.note.images.length, 1);
    const clearedCountdown = await t.json('PATCH', '/api/settings', { body: { countdown: null } });
    assert.equal(clearedCountdown.status, 200);
    assert.equal(clearedCountdown.data.settings.countdown, null);
    assert.ok(fs.existsSync(path.join(t.root, committed.data.result.safetySnapshot, 'data-before.zip')));
    assert.ok(listBackups(t.root, sid).length === 0, 'old automatic backups are archived out of the active list after replacement');
    // Stale/replayed token is rejected.
    assert.equal((await t.json('POST', '/api/packages/import/commit', { body: { token: importToken, confirm: true } })).status, 410);
  } finally { await t.app.close(); cleanup(t); }
});
