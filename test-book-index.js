'use strict';

/**
 * 全文索引纯逻辑单测（Node 直接跑，不需要 Electron）。
 * 用注入的假 reader 模拟一本 120 页的书，其中若干页是空文本（图片页）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-book-index-test-'));
process.env.MB_BOOK_INDEX_DIR = TMP_DIR;

const B = require('./book-index.js');
assert.equal(B.getIndexDir(), TMP_DIR);

// ---------- docKey / 文件名 ----------
const docKey = 'file:///C:/books/test-book.pdf';
const fn = B.docKeyToFileName(docKey);
assert.match(fn, /^[0-9a-f]{24}\.json$/);
assert.equal(B.docKeyToFileName(docKey), fn, '同一 docKey 文件名稳定');
assert.notEqual(fn, B.docKeyToFileName('file:///C:/books/other.pdf'));
assert.throws(() => B.docKeyToFileName(''), /不能为空/);
assert.throws(() => B.docKeyToFileName('x'.repeat(3000)), /过长/);
assert.equal(B.computeDocKey('file:///a.pdf#page=7'), 'file:///a.pdf');
assert.equal(B.computeDocKey('https://x/a.pdf?u=1'), 'https://x/a.pdf');

// ---------- 构造一本假书 ----------
const FAKE_PDF = path.join(TMP_DIR, 'fake-book.pdf');
fs.writeFileSync(FAKE_PDF, 'not a real pdf, just for stat()');

const TOTAL = 120;
const BLANK_PAGES = new Set([1, 2, 3, 60, 119]);
const fakePages = new Map();
for (let p = 1; p <= TOTAL; p++) {
  if (BLANK_PAGES.has(p)) {
    fakePages.set(p, '');
  } else if (p === 10) {
    fakePages.set(p, '第 1 章 基本概念\n本章介绍 C++ 的基本语法与变量类型。\n1.1 变量\n变量是内存中的一块区域。');
  } else if (p === 45) {
    fakePages.set(p, '第 2 章 类和对象\n类是一种用户自定义类型，支持封装与继承。\n本章讨论构造函数与析构函数。');
  } else {
    fakePages.set(p, '第 ' + p + ' 页的正文内容， discussing pointers and memory allocation 指针 内存。');
  }
}

const callLog = [];
const fakeReader = {
  localPathOf: (url) => String(url || '').replace(/^file:\/\//, ''),
  readTotalPages: async () => TOTAL,
  readPagesText: async (_fp, pages) => {
    callLog.push(pages.slice());
    const items = [];
    for (const p of pages) {
      items.push({ page: p, text: fakePages.get(p) || '' });
    }
    // 故意打乱顺序，验证索引会重排
    items.reverse();
    return { ok: true, total: TOTAL, items };
  }
};
B.setDeps({ pdf: fakeReader });

// ---------- 构建 ----------
(async () => {
  let progressCalls = 0;
  const built = await B.buildIndex({
    url: docKey, docKey, filePath: FAKE_PDF, title: '测试书',
    onProgress: () => { progressCalls++; }
  });
  assert.equal(built.ok, true, built.error || '');
  assert.equal(built.totalPages, TOTAL);
  assert.equal(built.imagePages, BLANK_PAGES.size, '空文本页应被标记为图片页');
  assert.equal(progressCalls, Math.ceil(TOTAL / B.BATCH_PAGES), '按批次报告进度');
  assert.equal(callLog.length, Math.ceil(TOTAL / B.BATCH_PAGES), '分批读取页文本');

  // 缓存命中：第二次构建不再读页
  const before = callLog.length;
  const again = await B.buildIndex({ url: docKey, docKey, filePath: FAKE_PDF });
  assert.equal(again.ok, true);
  assert.equal(again.cached, true);
  assert.equal(callLog.length, before, '文件未变时直接复用，不重复解析');

  // ---------- 状态 ----------
  let st = B.getStatus(docKey, FAKE_PDF);
  assert.equal(st.status, 'ready');
  assert.equal(st.totalPages, TOTAL);
  assert.equal(st.imagePages, BLANK_PAGES.size);
  assert.equal(st.chunks, TOTAL - BLANK_PAGES.size + BLANK_PAGES.size, '每页都有条目');

  // ---------- 检索 ----------
  const hit = B.searchBook(docKey, '封装 继承', 5);
  assert.equal(hit.ok, true, hit.error || '');
  assert.equal(hit.totalPages, TOTAL);
  assert.ok(hit.totalHits >= 1, '应命中第 2 章');
  assert.ok(hit.results.some((r) => r.page === 45), '命中页应包含第 45 页');
  assert.ok(hit.results[0].snippet.length > 0, '返回上下文片段');

  const enHit = B.searchBook(docKey, 'pointers memory', 5);
  assert.equal(enHit.ok, true);
  assert.ok(enHit.totalHits >= 1, '英文多词检索应命中');

  assert.equal(B.searchBook(docKey, '', 5).ok, false, '空检索词被拒');
  assert.equal(B.searchBook('file:///C:/books/no-index.pdf', 'x', 5).ok, false, '未建索引时明确失败');

  // ---------- 分段阅读 ----------
  const pages = B.readBookPages(docKey, 8, 12);
  assert.equal(pages.ok, true);
  assert.equal(pages.start, 8);
  assert.equal(pages.end, 12);
  assert.ok(pages.text.includes('第 1 章'), '读到第 10 页标题');
  assert.equal(B.readBookPages(docKey, 1, 3).imagePages.length, 3, '全图片页范围被标记');
  assert.equal(B.readBookPages(docKey, 1, 100).ok, false, '单次超过 40 页被拒');
  assert.equal(B.readBookPages(docKey, 20, 10).ok, false, '起止页颠倒被拒');

  // ---------- 目录 ----------
  const outline = B.bookOutline(docKey);
  assert.equal(outline.ok, true);
  assert.equal(outline.totalPages, TOTAL);
  assert.ok(outline.outline.some((o) => o.page === 10 && /第 1 章/.test(o.title)), '识别出第 1 章标题');
  assert.ok(outline.outline.some((o) => o.page === 45 && /第 2 章/.test(o.title)), '识别出第 2 章标题');

  // ---------- 增量失效：文件变化后重建 ----------
  fs.writeFileSync(FAKE_PDF, 'changed content, different size');
  st = B.getStatus(docKey, FAKE_PDF);
  assert.equal(st.status, 'stale', '文件变化后索引应标记为过期');
  const rebuilt = await B.buildIndex({ url: docKey, docKey, filePath: FAKE_PDF });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.cached, undefined, '过期索引应重建而非复用');
  assert.equal(B.getStatus(docKey, FAKE_PDF).status, 'ready');

  // ---------- 并发去重 ----------
  const key3 = 'file:///C:/books/concurrent.pdf';
  const fp3 = path.join(TMP_DIR, 'concurrent.pdf');
  fs.writeFileSync(fp3, 'concurrent fake pdf');
  const before2 = callLog.length;
  const [a, b] = await Promise.all([
    B.buildIndex({ url: key3, docKey: key3, filePath: fp3 }),
    B.buildIndex({ url: key3, docKey: key3, filePath: fp3 })
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(b.shared, true, '第二个调用共享同一构建任务');
  assert.equal(callLog.length - before2, Math.ceil(TOTAL / B.BATCH_PAGES), '并发只构建一次');

  // ---------- 损坏文件不静默覆盖 ----------
  const badKey = 'file:///C:/books/bad.pdf';
  fs.writeFileSync(B.indexFilePath(badKey), '{ not json');
  const bad = B.loadIndex(badKey);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /损坏/);
  assert.equal(fs.readFileSync(B.indexFilePath(badKey), 'utf8'), '{ not json', '损坏文件不被覆盖');

  // ---------- normalizeIndex 字段钳制 ----------
  const norm = B.normalizeIndex({
    type: 'book-index-doc', docKey: 'k', totalPages: '999',
    chunks: [
      { p: 3, t: 'abc' },
      { p: 3, t: 'dup' },
      { p: 0, t: 'bad' },
      { p: 4, t: '', img: true }
    ],
    outline: [{ title: 'x'.repeat(200), page: 2, level: 99 }]
  });
  assert.equal(norm.chunks.length, 2, '重复/非法页被剔除');
  assert.equal(norm.chunks[0].p, 3);
  assert.equal(norm.chunks[1].img, 1);
  assert.deepEqual(norm.imagePages, [4]);
  assert.equal(norm.outline[0].title.length, 80);
  assert.equal(norm.outline[0].level, 3);
  assert.equal(B.normalizeIndex({ type: 'wrong' }), null);

  // ---------- queryTerms ----------
  assert.deepEqual(B.queryTerms('C++ 指针'), ['指针']);
  assert.ok(B.queryTerms('第 三 章').includes('第三'));
  assert.ok(B.queryTerms('Memory Allocation').includes('memory'));

  // ---------- ensureIndex 不阻塞 ----------
  const key4 = 'file:///C:/books/ensure.pdf';
  const fp4 = path.join(TMP_DIR, 'ensure.pdf');
  fs.writeFileSync(fp4, 'ensure fake pdf');
  const t0 = Date.now();
  const ens = B.ensureIndex({ url: key4, docKey: key4, filePath: fp4 });
  assert.equal(ens.ok, true);
  assert.equal(ens.started, true);
  assert.ok(Date.now() - t0 < 100, 'ensureIndex 立即返回，不等待构建');
  // 等后台构建落盘
  for (let i = 0; i < 100; i++) {
    if (B.getStatus(key4, fp4).status === 'ready') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(B.getStatus(key4, fp4).status, 'ready', '后台构建最终完成');

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  console.log('book-index tests passed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
