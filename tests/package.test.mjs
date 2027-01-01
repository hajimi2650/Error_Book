import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSubject, getSubject, listSubjects } from '../app/server/subjects.mjs';
import { createQuestion, listQuestions } from '../app/server/questions.mjs';
import { exportCompletePackage, analyzeImportPackage, commitImportPackage, cleanupImportWorkDir, newImportToken } from '../app/server/package.mjs';
import { makeBackup, listBackups } from '../app/server/backups.mjs';
import { ensureRootLayout, loadSettings, updateSettings, saveApiKey, readApiKey } from '../app/server/settings.mjs';
import { buildZip } from '../app/server/archive.mjs';
import { runHealthCheck } from '../app/server/health.mjs';
import { subjectImagesDir } from '../app/server/db.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const TREE = '- 高数\n  - 导数\n    - 复合函数求导\n- 线代\n  - 矩阵';
const BASE = path.resolve('tests', '.tmp-package-tests');
let seq = 0;
function setup() {
  fs.mkdirSync(BASE, { recursive: true });
  const root = path.join(BASE, `pkg-${process.pid}-${Date.now()}-${++seq}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  ensureRootLayout(root);
  return root;
}
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

test('backup rotation keeps exactly the configured number', () => {
  const root = setup();
  try {
    const subject = createSubject(root, { name: '备份轮换', treeText: TREE });
    updateSettings(root, { backup_keep: 5 });
    for (let i = 0; i < 9; i += 1) makeBackup(root, subject.id, 'test');
    assert.equal(listBackups(root, subject.id).length, 5);
    assert.equal(loadSettings(root).backup_keep, 5);
  } finally { cleanup(root); }
});

test('health check reports a missing image specifically', () => {
  const root = setup();
  try {
    const subject = createSubject(root, { name: '健康检查', treeText: TREE });
    const q = createQuestion(root, subject.id, {
      source: '来源', errorReason: '错因', mainCategory: ['高数', '导数', '复合函数求导'], auxTags: [], weightTenths: 50, images: [{ buffer: PNG }],
    });
    const fileName = q.images[0].fileName;
    fs.rmSync(path.join(subjectImagesDir(root, subject.id), fileName));
    const health = runHealthCheck(root);
    assert.equal(health.ok, false);
    assert.ok(health.summary.errors >= 1);
    const missing = health.subjects[0].findings.find((f) => f.code === 'image_missing');
    assert.ok(missing);
    assert.match(missing.message, /缺少图片文件/);
  } finally { cleanup(root); }
});

test('import rejects newer format versions and secret-bearing manifests', () => {
  const root = setup();
  try {
    const token = newImportToken();
    const newer = buildZip([{ name: 'manifest.json', data: JSON.stringify({ app: 'shu2-wrongbook', app_version: '9', format_version: 999, files: [] }) }]);
    assert.throws(() => analyzeImportPackage(root, newer, token), (e) => e.code === 'PACKAGE_NEWER_VERSION');
    const badManifest = {
      app: 'shu2-wrongbook', app_version: '1', format_version: 1, files: [
        { path: 'data/secrets.json', size: 0, sha256: '0'.repeat(64) },
      ],
    };
    const secretZip = buildZip([{ name: 'manifest.json', data: JSON.stringify(badManifest) }]);
    assert.throws(() => analyzeImportPackage(root, secretZip, newImportToken()), (e) => e.code === 'PACKAGE_UNSAFE');
    const notZip = Buffer.from('not a zip');
    assert.throws(() => analyzeImportPackage(root, notZip, newImportToken()), (e) => e.code === 'ARCHIVE_INVALID');
  } finally { cleanup(root); }
});

test('a failed post-swap health check rolls back all data, backups and keeps API key', () => {
  const root = setup();
  try {
    const subject = createSubject(root, { name: '回滚测试', treeText: TREE });
    const q = createQuestion(root, subject.id, {
      source: '来源', errorReason: '错因', mainCategory: ['高数', '导数', '复合函数求导'], auxTags: [], weightTenths: 50, images: [{ buffer: PNG }],
    });
    const other = createSubject(root, { name: '导出的其他科目', treeText: TREE });
    updateSettings(root, { last_subject_id: subject.id });
    saveApiKey(root, 'sk-rollback-0123456789abcdef');
    const exported = exportCompletePackage(root, { now: new Date() });
    const zipBuffer = fs.readFileSync(path.join(root, 'exports', exported.fileName));
    const token = newImportToken();
    const analyzed = analyzeImportPackage(root, zipBuffer, token);
    // Corrupt the validated staging copy after analysis to force the post-swap health check to fail.
    const images = fs.readdirSync(path.join(analyzed.stagingDir, 'data', 'subjects', subject.id, 'images'));
    assert.ok(images.length >= 1);
    fs.rmSync(path.join(analyzed.stagingDir, 'data', 'subjects', subject.id, 'images', images[0]));
    // Add a current-only subject that must be restored after rollback.
    const currentOnly = createSubject(root, { name: '回滚前新增', treeText: TREE });
    const backupsBefore = listBackups(root, subject.id).map((b) => b.fileName).sort();
    const beforeCount = listSubjects(root).length;
    assert.throws(() => commitImportPackage(root, { stagingDir: analyzed.stagingDir, token, now: new Date() }), (e) => e.code === 'IMPORT_HEALTH_FAILED' && e.status === 422);
    assert.equal(listSubjects(root).length, beforeCount, 'current subjects restored');
    assert.ok(getSubject(root, currentOnly.id));
    assert.equal(listQuestions(root, subject.id).total, 1);
    assert.equal(readApiKey(root), 'sk-rollback-0123456789abcdef');
    assert.deepEqual(listBackups(root, subject.id).map((b) => b.fileName).sort(), backupsBefore, 'active backups restored');
    const beforeDir = path.join(root, 'backups', 'import_before');
    assert.equal(fs.existsSync(beforeDir) ? fs.readdirSync(beforeDir).length : 0, 0, 'rolled-back safety folder is removed');
    cleanupImportWorkDir(root, token);
  } finally { cleanup(root); }
});
