import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import {
  PROJECT_ROOT, APP_ID, APP_NAME, APP_VERSION, FORMAT_VERSION, DEFAULT_PORT,
  MAX_IMPORT_PACKAGE_BYTES, PRICE_CHECK_DATE, PRICING_DOC_URL, resolvePaths, BACKUP_KIND_LABELS,
} from './config.mjs';
import {
  AppError, randomToken, safeEqual, localDateKey, localMonthKey, nowIso, ensureDir, removeDirSafe, pathExists,
} from './util.mjs';
import {
  ensureRootLayout, loadSettings, updateSettings, settingsForClient, saveApiKey, deleteApiKey, getApiKeyInfo,
  officialPricesFor, getMonthUsage,
} from './settings.mjs';
import { createLogger, logException } from './logging.mjs';
import {
  listSubjects, getSubject, createSubject, updateSubject, deleteSubject, getTree, importTree, previewTreeText,
} from './subjects.mjs';
import {
  getTodayState, markDone, drawExtra, getReviewData, submitFeedback,
} from './study.mjs';
import {
  getQuestionDetail, listQuestions, listSources, createQuestion, updateQuestion, deleteQuestion,
  addQuestionImages, deleteQuestionImage, undoWeight, resolveImageFile, getRecycleInfo, clearRecycle,
} from './questions.mjs';
import { getNote, saveNote, clearNote } from './notes.mjs';
import { getReportOffer, dismissReportPrompt, generateReport, retryReportAi, listReports, getReport } from './reports.mjs';
import { suggestWeight, testConnection, officialPrices } from './ai.mjs';
import { listBackups, restoreBackup } from './backups.mjs';
import { runHealthCheck } from './health.mjs';
import {
  exportCompletePackage, analyzeImportPackage, commitImportPackage, cleanupImportWorkDir, newImportToken, readExportFile,
} from './package.mjs';
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_QUESTION } from './config.mjs';
import { withDb, subjectDbPath } from './db.mjs';
import { publicStates } from './weights.mjs';

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const IMAGE_MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function htmlCsp() {
  return "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'";
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function sendError(res, err, logger, context = '') {
  if (res.writableEnded) { try { res.end(); } catch { /* ignore */ } return; }
  if (err instanceof AppError) {
    if (err.status >= 500) logException(logger, err, context);
    sendJson(res, err.status, { code: err.code, message: err.message, details: err.details ?? null });
    return;
  }
  logException(logger, err, context);
  sendJson(res, 500, { code: 'INTERNAL', message: '程序内部出错了。你的数据没有被删除；请刷新或查看 logs/app.log。' });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const onData = (chunk) => {
      total += chunk.length;
      if (total > limit) {
        done = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        reject(new AppError('BODY_TOO_LARGE', '请求内容太大，超过了允许的大小。', 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } };
    const onError = (err) => { if (!done) { done = true; reject(err); } };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

async function saveRequestToFile(req, file, limit) {
  ensureDir(path.dirname(file));
  const out = fs.createWriteStream(file, { flags: 'wx' });
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new AppError('PACKAGE_TOO_LARGE', '数据包超过了大小上限。', 413);
      if (!out.write(chunk)) await once(out, 'drain');
    }
    await new Promise((resolve, reject) => {
      out.end(resolve);
      out.once('error', reject);
    });
    return size;
  } catch (err) {
    out.destroy();
    throw err;
  }
}

export function createApp({
  root = PROJECT_ROOT, token = randomToken(32), port = DEFAULT_PORT, logger = null,
  exitOnShutdown = false,
} = {}) {
  const paths = ensureRootLayout(root);
  const log = logger || createLogger(paths.logsDir);
  // Import staging is short-lived and never survives a restart.
  try { fs.rmSync(paths.importTempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  ensureDir(paths.importBeforeDir);
  const activeImports = new Map();
  let actualPort = port;
  let closing = false;
  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  function parseCookies(req) {
    const raw = req.headers.cookie || '';
    const out = {};
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    return out;
  }

  function authHeaderOk(req) {
    const h = req.headers['x-local-token'];
    return typeof h === 'string' && safeEqual(h, token);
  }

  function cookieOk(req) {
    return safeEqual(parseCookies(req).app_session || '', token);
  }

  function requestHostOk(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return allowedHosts().has(host);
  }

  function originOk(req) {
    const origin = req.headers.origin;
    if (!origin) return req.method === 'GET' || req.method === 'HEAD';
    return allowedOrigins().has(String(origin).toLowerCase());
  }

  function decodeParams(groups) {
    const out = {};
    for (const [k, v] of Object.entries(groups || {})) {
      try { out[k] = decodeURIComponent(String(v)); } catch { throw new AppError('BAD_URL', '网址里的参数编码不正确。'); }
    }
    return out;
  }

  async function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { sendText(res, 405, 'Method Not Allowed'); return; }
    let rel;
    if (pathname === '/' || pathname === '') rel = '/index.html';
    else rel = pathname;
    let decoded;
    try { decoded = decodeURIComponent(rel); } catch { sendText(res, 400, 'Bad Request'); return; }
    if (decoded.includes('\0')) { sendText(res, 400, 'Bad Request'); return; }
    const webRoot = path.resolve(paths.webDir);
    const filePath = path.resolve(webRoot, `.${decoded}`);
    if (!filePath.startsWith(webRoot + path.sep)) { sendText(res, 404, 'Not Found'); return; }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) { sendText(res, 404, 'Not Found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    if (filePath === path.join(webRoot, 'index.html')) {
      let html = fs.readFileSync(filePath, 'utf8');
      html = html.replaceAll('__LOCAL_TOKEN__', token).replaceAll('__APP_VERSION__', APP_VERSION);
      res.setHeader('Content-Security-Policy', htmlCsp());
      res.setHeader('Set-Cookie', `app_session=${token}; Path=/; HttpOnly; SameSite=Strict`);
      if (req.method === 'HEAD') { res.statusCode = 200; res.setHeader('Content-Type', WEB_MIME['.html']); res.end(); return; }
      sendText(res, 200, html, WEB_MIME['.html']);
      return;
    }
    const type = WEB_MIME[ext];
    if (!type) { sendText(res, 404, 'Not Found'); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', type);
    if (req.method === 'HEAD') { res.statusCode = 200; res.end(); return; }
    fs.createReadStream(filePath).on('error', () => { try { res.destroy(); } catch { /* ignore */ } }).pipe(res);
  }

  async function readJsonBody(req, limit = 2 * 1024 * 1024) {
    const buf = await readBody(req, limit);
    if (!buf.length) return {};
    let obj;
    try { obj = JSON.parse(buf.toString('utf8')); } catch { throw new AppError('BODY_INVALID', '请求数据不是合法的 JSON。'); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new AppError('BODY_INVALID', '请求数据格式不对。');
    return obj;
  }

  async function readMultipart(req) {
    const type = req.headers['content-type'] || '';
    if (!String(type).startsWith('multipart/form-data')) throw new AppError('BODY_INVALID', '上传请求的格式不对。');
    const buf = await readBody(req, 220 * 1024 * 1024);
    let form;
    try {
      form = await new Response(buf, { headers: { 'content-type': type } }).formData();
    } catch { throw new AppError('BODY_INVALID', '上传表单无法解析，请重试。'); }
    return form;
  }

  async function readUploadImages(req, field = 'images') {
    const form = await readMultipart(req);
    const rawFiles = form.getAll(field);
    if (rawFiles.some((f) => typeof f === 'string')) throw new AppError('IMAGE_INVALID', '图片字段格式不对。');
    const images = [];
    for (const file of rawFiles) {
      if (!file || typeof file.arrayBuffer !== 'function') continue;
      if (file.size > MAX_IMAGE_BYTES) throw new AppError('IMAGE_TOO_LARGE', '单张图片不能超过 20 MB。');
      images.push({ buffer: Buffer.from(await file.arrayBuffer()), originalName: file.name || '' });
    }
    return { form, images };
  }

  async function streamImportUpload(req, tokenId) {
    const tempFile = path.join(paths.importTempDir, `${tokenId}.upload.zip`);
    ensureDir(paths.importTempDir);
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > MAX_IMPORT_PACKAGE_BYTES) throw new AppError('PACKAGE_TOO_LARGE', '数据包超过了大小上限。', 413);
    const size = await saveRequestToFile(req, tempFile, MAX_IMPORT_PACKAGE_BYTES);
    return { tempFile, size };
  }

  const routes = [];
  function route(method, regex, handler) { routes.push({ method, regex, handler }); }

  // ---- bootstrap / settings ----
  route('GET', /^\/api\/bootstrap$/, async ({ req }) => {
    const settings = settingsForClient(root);
    const today = localDateKey();
    const subjects = listSubjects(root).map((s) => {
      let done = 0;
      let questionCount = 0;
      try {
        const counts = withDb(subjectDbPath(root, s.id), (db) => ({
          done: db.prepare('SELECT COUNT(*) AS c FROM completions WHERE completed_date = ?').get(today).c,
          questions: db.prepare('SELECT COUNT(*) AS c FROM questions').get().c,
        }));
        done = counts.done;
        questionCount = counts.questions;
      } catch { done = 0; questionCount = 0; }
      return {
        id: s.id, name: s.name, dailyTarget: s.daily_target, isolationDays: s.isolation_days,
        questionCount, todayDone: done, createdAt: s.created_at,
      };
    });
    const ids = new Set(subjects.map((s) => s.id));
    const lastSubjectId = settings.last_subject_id && ids.has(settings.last_subject_id) ? settings.last_subject_id : (subjects[0]?.id || null);
    return {
      app: { id: APP_ID, name: APP_NAME, version: APP_VERSION, formatVersion: FORMAT_VERSION },
      tokenEcho: null,
      settings,
      subjects,
      lastSubjectId,
      states: publicStates(),
      priceInfo: { checkDate: PRICE_CHECK_DATE, docUrl: PRICING_DOC_URL, official: officialPrices() },
    };
  });

  route('PATCH', /^\/api\/settings$/, async ({ req }) => {
    const body = await readJsonBody(req);
    if (Object.prototype.hasOwnProperty.call(body, 'last_subject_id') && typeof body.last_subject_id === 'string') {
      getSubject(root, body.last_subject_id);
    }
    updateSettings(root, body);
    return { settings: settingsForClient(root) };
  });

  route('POST', /^\/api\/settings\/api-key$/, async ({ req }) => {
    const body = await readJsonBody(req);
    saveApiKey(root, body.apiKey);
    return { settings: settingsForClient(root) };
  });

  route('DELETE', /^\/api\/settings\/api-key$/, async () => {
    deleteApiKey(root);
    return { settings: settingsForClient(root) };
  });

  route('POST', /^\/api\/settings\/ai\/test$/, async ({ req }) => {
    const body = await readJsonBody(req);
    const settings = loadSettings(root);
    const result = await testConnection(root, settings, typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey : null);
    return { result };
  });

  route('POST', /^\/api\/tree\/preview$/, async ({ req }) => {
    const body = await readJsonBody(req);
    return previewTreeText(body.text);
  });

  // ---- subjects ----
  route('POST', /^\/api\/subjects$/, async ({ req }) => {
    const body = await readJsonBody(req);
    const subject = createSubject(root, { name: body.name, treeText: body.treeText });
    updateSettings(root, { last_subject_id: subject.id });
    return { subject };
  });

  route('PATCH', /^\/api\/subjects\/(?<subjectId>[^/]+)$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const subject = updateSubject(root, params.subjectId, body);
    return { subject };
  });

  route('DELETE', /^\/api\/subjects\/(?<subjectId>[^/]+)$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const current = loadSettings(root);
    const result = deleteSubject(root, params.subjectId, body.confirmName);
    if (current.last_subject_id === params.subjectId) {
      const remaining = listSubjects(root);
      updateSettings(root, { last_subject_id: remaining[0]?.id || null });
    }
    return { deleted: result };
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/tree$/, async ({ params }) => {
    const tree = getTree(root, params.subjectId);
    return { nodes: tree.nodes, markdown: tree.markdown, questionCount: tree.questionCount };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/tree$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    return importTree(root, params.subjectId, body.text);
  });

  // ---- today / review / feedback ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/today$/, async ({ params }) => {
    const now = new Date();
    const state = getTodayState(root, params.subjectId, { now });
    const subject = getSubject(root, params.subjectId);
    const reportOffer = getReportOffer(root, subject, state.date);
    return { ...state, reportOffer };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/today\/done$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    return markDone(root, params.subjectId, { drawId: body.drawId || null, now: new Date() });
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/today\/extra$/, async ({ params }) => {
    return drawExtra(root, params.subjectId, { now: new Date() });
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/review$/, async ({ params }) => {
    return getReviewData(root, params.subjectId, { now: new Date() });
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/feedback$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    return submitFeedback(root, params.subjectId, {
      items: body.items, confirmOverLimit: body.confirmOverLimit === true, skipAi: body.skipAi === true, now: new Date(),
    });
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/weight-suggestion$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    if (typeof body.errorReason !== 'string' || !body.errorReason.trim()) throw new AppError('ERROR_REASON_REQUIRED', '请先填写错误原因，再请 AI 给建议。');
    if (body.errorReason.length > 5000) throw new AppError('ERROR_REASON_TOO_LONG', '错误原因最多 5000 个字符。');
    const settings = loadSettings(root);
    const result = await suggestWeight(root, settings, body.errorReason.trim(), {
      confirmOverLimit: body.confirmOverLimit === true, subjectId: params.subjectId, now: new Date(),
    });
    return { weightTenths: result.weightTenths, weight: result.weightTenths / 10, reason: result.reason };
  });

  // ---- questions ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions$/, async ({ params, url }) => {
    return listQuestions(root, params.subjectId, {
      q: url.searchParams.get('q') || '',
      mainCategory: url.searchParams.get('mainCategory') || '',
      sort: url.searchParams.get('sort') || 'recent_done',
      now: new Date(),
    });
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/sources$/, async ({ params }) => {
    return { sources: listSources(root, params.subjectId) };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions$/, async ({ req, params }) => {
    const { form, images } = await readUploadImages(req);
    let meta;
    try { meta = JSON.parse(String(form.get('meta') || '')); } catch { throw new AppError('BODY_INVALID', '错题信息格式不对。'); }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new AppError('BODY_INVALID', '错题信息格式不对。');
    const question = createQuestion(root, params.subjectId, {
      source: meta.source, errorReason: meta.errorReason, mainCategory: meta.mainCategory, auxTags: meta.auxTags || [],
      weightTenths: meta.weightTenths ?? 50, aiInitialWeightTenths: meta.aiInitialWeightTenths ?? null,
      aiInitialReason: meta.aiInitialReason ?? null, images, now: new Date(),
    });
    return { question };
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)$/, async ({ params }) => {
    return { question: getQuestionDetail(root, params.subjectId, params.questionId, { now: new Date() }) };
  });

  route('PATCH', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const question = updateQuestion(root, params.subjectId, params.questionId, body, { now: new Date() });
    return { question };
  });

  route('DELETE', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const result = deleteQuestion(root, params.subjectId, params.questionId, { confirm: body.confirm === true });
    return result;
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/images$/, async ({ req, params }) => {
    const { images } = await readUploadImages(req);
    const question = addQuestionImages(root, params.subjectId, params.questionId, images);
    return { question };
  });

  route('DELETE', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/images\/(?<imageId>[^/]+)$/, async ({ params }) => {
    const question = deleteQuestionImage(root, params.subjectId, params.questionId, params.imageId);
    return { question };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/undo-weight$/, async ({ params }) => {
    return { question: undoWeight(root, params.subjectId, params.questionId) };
  });

  // ---- per-question notes ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/note$/, async ({ params }) => {
    return { note: getNote(root, params.subjectId, params.questionId) };
  });

  route('PUT', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/note$/, async ({ req, params }) => {
    const { form, images } = await readUploadImages(req);
    let imageOrder;
    if (form.has('imageOrder')) {
      try { imageOrder = JSON.parse(String(form.get('imageOrder') || '[]')); } catch { throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。'); }
      if (!Array.isArray(imageOrder)) throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。');
    }
    const note = saveNote(root, params.subjectId, params.questionId, {
      html: String(form.get('html') ?? ''),
      imageOrder,
      newImages: images,
      now: new Date(),
    });
    return { note };
  });

  route('DELETE', /^\/api\/subjects\/(?<subjectId>[^/]+)\/questions\/(?<questionId>[^/]+)\/note$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    return clearNote(root, params.subjectId, params.questionId, { confirm: body.confirm === true, now: new Date() });
  });

  // ---- reports ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/reports$/, async ({ params }) => {
    getSubject(root, params.subjectId);
    return { reports: listReports(root, params.subjectId) };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/reports\/generate$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const report = await generateReport(root, params.subjectId, String(body.month || ''), {
      confirmOverLimit: body.confirmOverLimit === true, skipAi: body.skipAi === true, now: new Date(),
    });
    return { report };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/reports\/prompt-dismiss$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    return dismissReportPrompt(root, params.subjectId, String(body.month || ''));
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/reports\/(?<month>[^/]+)$/, async ({ params }) => {
    return { report: getReport(root, params.subjectId, params.month) };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/reports\/(?<month>[^/]+)\/retry-ai$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    const report = await retryReportAi(root, params.subjectId, params.month, {
      confirmOverLimit: body.confirmOverLimit === true, now: new Date(),
    });
    return { report };
  });

  // ---- backups / recycle ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/backups$/, async ({ params }) => {
    getSubject(root, params.subjectId);
    return { backups: listBackups(root, params.subjectId) };
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/backups\/(?<fileName>[^/]+)\/restore$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    if (body.confirm !== true) throw new AppError('RESTORE_CONFIRM_REQUIRED', '恢复备份需要二次确认。');
    return restoreBackup(root, params.subjectId, params.fileName);
  });

  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/recycle$/, async ({ params }) => {
    return getRecycleInfo(root, params.subjectId);
  });

  route('POST', /^\/api\/subjects\/(?<subjectId>[^/]+)\/recycle\/clear$/, async ({ req, params }) => {
    const body = await readJsonBody(req);
    if (body.confirm !== true) throw new AppError('RECYCLE_CONFIRM_REQUIRED', '清空回收站需要确认。');
    return clearRecycle(root, params.subjectId);
  });

  route('GET', /^\/api\/health$/, async () => runHealthCheck(root, { now: new Date() }));

  // ---- packages ----
  route('POST', /^\/api\/packages\/export$/, async () => {
    const info = exportCompletePackage(root, { now: new Date() });
    return {
      fileName: info.fileName, relativePath: info.relativePath, size: info.size, exportedAt: info.exportedAt,
      counts: info.manifest.counts,
    };
  });

  route('GET', /^\/api\/packages\/exports\/(?<fileName>[^/]+)$/, async ({ params, res }) => {
    const file = readExportFile(root, params.fileName);
    const stat = fs.statSync(file);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="data-export.zip"; filename*=UTF-8''${encodeURIComponent(params.fileName)}`);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(file).on('error', () => { try { res.destroy(); } catch { /* ignore */ } }).pipe(res);
    return undefined;
  });

  route('POST', /^\/api\/packages\/import\/analyze$/, async ({ req, res }) => {
    const tokenId = newImportToken();
    let upload = null;
    try {
      upload = await streamImportUpload(req, tokenId);
      const buffer = fs.readFileSync(upload.tempFile);
      const analyzed = analyzeImportPackage(root, buffer, tokenId, { now: new Date() });
      activeImports.set(tokenId, { stagingDir: analyzed.stagingDir, preview: analyzed.preview, createdAt: Date.now() });
      try { fs.rmSync(upload.tempFile, { force: true }); } catch { /* ignore */ }
      sendJson(res, 200, { token: tokenId, preview: analyzed.preview });
      return undefined;
    } catch (err) {
      if (upload?.tempFile) { try { fs.rmSync(upload.tempFile, { force: true }); } catch { /* ignore */ } }
      try { cleanupImportWorkDir(root, tokenId); } catch { /* ignore */ }
      throw err;
    }
  });

  route('POST', /^\/api\/packages\/import\/commit$/, async ({ req }) => {
    const body = await readJsonBody(req);
    if (body.confirm !== true) throw new AppError('IMPORT_CONFIRM_REQUIRED', '导入整包会替换当前全部数据，需要再次确认。');
    const tokenId = String(body.token || '');
    const active = activeImports.get(tokenId);
    if (!active) throw new AppError('IMPORT_TOKEN_INVALID', '导入预览已失效，请重新选择数据包。', 410);
    try {
      const result = commitImportPackage(root, { stagingDir: active.stagingDir, token: tokenId, now: new Date() });
      activeImports.delete(tokenId);
      cleanupImportWorkDir(root, tokenId);
      return { result };
    } catch (err) {
      if (err?.code !== 'IMPORT_ROLLBACK_FAILED') {
        activeImports.delete(tokenId);
        cleanupImportWorkDir(root, tokenId);
      }
      throw err;
    }
  });

  route('POST', /^\/api\/packages\/import\/cancel$/, async ({ req }) => {
    const body = await readJsonBody(req);
    const tokenId = String(body.token || '');
    activeImports.delete(tokenId);
    cleanupImportWorkDir(root, tokenId);
    return { ok: true };
  });

  // ---- image file (cookie accepted for <img> and new-tab viewing) ----
  route('GET', /^\/api\/subjects\/(?<subjectId>[^/]+)\/images\/(?<fileName>[^/]+)$/, async ({ params, req, res }) => {
    getSubject(root, params.subjectId);
    const found = resolveImageFile(root, params.subjectId, params.fileName);
    if (!found) throw new AppError('IMAGE_NOT_FOUND', '图片文件不存在。', 404);
    const buffer = fs.readFileSync(found.path);
    res.statusCode = 200;
    res.setHeader('Content-Type', IMAGE_MIME[found.ext] || 'application/octet-stream');
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.end(buffer);
    return undefined;
  });

  // ---- shutdown ----
  route('POST', /^\/api\/shutdown$/, async ({ res }) => {
    if (res.writableEnded) return undefined;
    res.setHeader('Connection', 'close');
    sendJson(res, 200, { ok: true, message: '程序已退出。可以关闭这个页面了。' });
    setTimeout(() => {
      closing = true;
      try { server.close(); } catch { /* ignore */ }
      try { for (const im of activeImports.values()) removeDirSafe(im.stagingDir); } catch { /* ignore */ }
      if (exitOnShutdown) setTimeout(() => process.exit(0), 200).unref?.();
    }, 80);
    return undefined;
  });

  async function dispatchApi(req, res, url, pathname) {
    const method = req.method || 'GET';
    if (!requestHostOk(req)) { sendJson(res, 403, { code: 'HOST_FORBIDDEN', message: '只允许从本机地址访问。' }); return; }
    if (pathname === '/api/ping') {
      if (method !== 'GET') { sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '请求方法不允许。' }); return; }
      sendJson(res, 200, { ok: true, app: APP_ID, version: APP_VERSION, formatVersion: FORMAT_VERSION });
      return;
    }
    if (!originOk(req)) { sendJson(res, 403, { code: 'ORIGIN_FORBIDDEN', message: '请求来源不被允许。' }); return; }
    const isImageGet = method === 'GET' && /^\/api\/subjects\/[^/]+\/images\/[^/]+$/.test(pathname);
    const isExportGet = method === 'GET' && /^\/api\/packages\/exports\/[^/]+$/.test(pathname);
    const authed = authHeaderOk(req) || ((isImageGet || isExportGet) && cookieOk(req));
    if (!authed) { sendJson(res, 401, { code: 'UNAUTHORIZED', message: '本地会话令牌无效，请刷新页面后重试。' }); return; }

    let matched = null;
    let params = {};
    let methodMismatch = false;
    for (const r of routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      if (r.method !== method) { methodMismatch = true; continue; }
      matched = r; params = decodeParams(m.groups); break;
    }
    if (!matched) {
      if (methodMismatch) sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: '请求方法不允许。' });
      else sendJson(res, 404, { code: 'NOT_FOUND', message: '接口不存在。' });
      return;
    }
    try {
      const result = await matched.handler({ req, res, params, url });
      if (result !== undefined && !res.writableEnded) sendJson(res, 200, result);
    } catch (err) {
      sendError(res, err, log, `${method} ${pathname.split('?')[0]}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    const actual = server.address()?.port;
    if (actual) actualPort = actual;
    try {
      let url;
      try { url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`); } catch { throw new AppError('BAD_URL', '网址格式不正确。'); }
      const pathname = url.pathname;
      if (pathname.startsWith('/api/')) {
        await dispatchApi(req, res, url, pathname);
      } else {
        if (!requestHostOk(req)) { sendText(res, 403, 'Forbidden'); return; }
        await handleStatic(req, res, pathname);
      }
    } catch (err) {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      setSecurityHeaders(res);
      if (err instanceof AppError) sendJson(res, err.status, { code: err.code, message: err.message, details: err.details ?? null });
      else { logException(log, err, `${req.method} ${String(req.url || '').split('?')[0]}`); sendJson(res, 500, { code: 'INTERNAL', message: '程序内部出错了。请刷新重试或查看 logs/app.log。' }); }
    }
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') actualPort = addr.port;
  });

  async function close() {
    closing = true;
    try { for (const im of activeImports.values()) removeDirSafe(im.stagingDir); } catch { /* ignore */ }
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
      server.closeAllConnections?.();
      setTimeout(resolve, 500).unref?.();
    });
  }

  return {
    server, token, root, paths, logger: log, activeImports, exitOnShutdown,
    get port() { return actualPort; },
    setPort(p) { actualPort = p; },
    close,
  };
}

export async function startApp({
  root = PROJECT_ROOT, port = DEFAULT_PORT, token = randomToken(32), logger = null, exitOnShutdown = true,
} = {}) {
  const app = createApp({ root, port, token, logger, exitOnShutdown });
  await new Promise((resolve, reject) => {
    const onError = (err) => { app.server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { app.server.removeListener('error', onError); resolve(); };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(port, '127.0.0.1');
  });
  const addr = app.server.address();
  if (addr && typeof addr === 'object') app.setPort(addr.port);
  app.logger.info(`${APP_NAME} v${APP_VERSION} 已启动：http://127.0.0.1:${app.port}`);
  return app;
}
