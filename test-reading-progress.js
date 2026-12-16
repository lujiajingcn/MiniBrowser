'use strict';

/** 阅读进度存储纯逻辑单测（Node 直接跑，不需要 Electron）。 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-progress-test-'));
process.env.MB_READING_PROGRESS_DIR = TMP_DIR;

const P = require('./reading-progress.js');

assert.equal(P.getProgressDir(), TMP_DIR);

const key1 = 'mb-view://markdown/C%3A%2Fbooks%2Fnote.md';
const key2 = 'file:///C:/books/scan.pdf';

// ---------- 文件名与隔离 ----------
const fn1 = P.docKeyToFileName(key1);
assert.match(fn1, /^[0-9a-f]{24}\.json$/);
assert.equal(P.docKeyToFileName(key1), fn1, '同一 docKey 文件名必须稳定');
assert.notEqual(fn1, P.docKeyToFileName(key2));
assert.throws(() => P.docKeyToFileName(''), /不能为空/);
assert.throws(() => P.docKeyToFileName('x'.repeat(3000)), /过长/);

// 初始为空
let r = P.getProgress(key1);
assert.equal(r.ok, true);
assert.equal(r.record, null);

// ---------- 滚动型进度 ----------
const first = P.saveProgress({
  docKey: key1, title: '经济学笔记', mode: 'scroll',
  scrollY: 1200, scrollHeight: 4000, viewportHeight: 800, ratio: 0.3,
  heading: '第二章 价格机制', addMs: 65000, countOpen: true
});
assert.equal(first.ok, true, first.error || '');
assert.equal(first.record.ratio, 0.3);
assert.equal(first.record.totalMs, 65000);
assert.equal(first.record.openCount, 1);
assert.equal(first.record.createdAt.length > 0, true);

// 增量累加与标题保留
const second = P.saveProgress({
  docKey: key1, mode: 'scroll', scrollY: 2400, scrollHeight: 4000,
  viewportHeight: 800, ratio: 0.99, addMs: 35000
});
assert.equal(second.ok, true);
assert.equal(second.record.totalMs, 100000, '阅读时长应累加');
assert.equal(second.record.ratio, 0.99);
assert.equal(second.record.title, '经济学笔记', '未传标题时保留已有标题');
assert.equal(second.record.openCount, 1, '未标记打开时不重复计数');
assert.equal(second.record.createdAt, first.record.createdAt, 'createdAt 不被覆盖');

// 异常值被钳制，不会写坏文件
const third = P.saveProgress({
  docKey: key1, mode: 'scroll', ratio: 5, scrollY: -100, addMs: 999999999
});
assert.equal(third.ok, true);
assert.equal(third.record.ratio, 1);
assert.equal(third.record.scrollY, 0);
assert.equal(third.record.totalMs, 100000 + P.MAX_ADD_MS, '单次增量受 5 分钟上限约束');

// ---------- 页码型进度 ----------
const pdf = P.saveProgress({
  docKey: key2, title: '扫描书', mode: 'page', page: 17, totalPages: 240,
  addMs: 120000, countOpen: true
});
assert.equal(pdf.ok, true);
assert.equal(pdf.record.page, 17);
assert.equal(pdf.record.totalPages, 240);
assert.equal(pdf.record.mode, 'page');
assert.equal(pdf.record.scrollY, 0, '页码型不应残留滚动位置');
assert.equal(P.getProgress(key1).record.page, 0, '两个文档互不干扰');
assert.equal(P.getProgress(key2).record.totalMs, 120000);

// ---------- 列表 ----------
const all = P.listAllProgress();
assert.equal(all.ok, true);
assert.equal(all.records.length, 2);
assert.ok(all.records.every((x) => x.docKey === key1 || x.docKey === key2));

// ---------- 规范化安全值 ----------
const norm = P.normalizeRecord({
  type: 'reading-progress-doc', docKey: 'x', mode: 'weird',
  page: -3, ratio: 12, totalMs: -1, heading: 'h'.repeat(1000)
});
assert.equal(norm.mode, 'scroll');
assert.equal(norm.page, 0);
assert.equal(norm.ratio, 1);
assert.equal(norm.totalMs, 0);
assert.equal(norm.heading.length, 300);
assert.equal(P.normalizeRecord({ type: 'other' }), null);

// ---------- 损坏文件不覆盖 ----------
const brokenKey = 'mb-view://epub/broken.epub';
fs.writeFileSync(P.docFilePath(brokenKey), '{ broken json', 'utf8');
const br = P.getProgress(brokenKey);
assert.equal(br.ok, false);
assert.match(br.error, /损坏/);
assert.equal(fs.readFileSync(P.docFilePath(brokenKey), 'utf8'), '{ broken json');

// ---------- 清除（无 Electron 环境时拒绝永久删除） ----------
(async () => {
  const cl = await P.clearProgress(key1);
  assert.equal(cl.ok, false, 'Node 环境没有回收站 API，不应永久删除');
  assert.equal(fs.existsSync(P.docFilePath(key1)), true);

  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  console.log('test-reading-progress: ALL PASS (' + [
    'filename', 'isolation', 'scroll', 'page', 'elapsed', 'clamp',
    'list', 'normalize', 'corrupt', 'safe-clear'
  ].join(', ') + ')');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
