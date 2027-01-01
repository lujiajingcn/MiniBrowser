'use strict';

/**
 * 全书 OCR 缓存单测（Node 直接跑，不需要 Electron / 真实 PDF）。
 *
 * 两部分：
 *  1. 纯逻辑（book-ocr-core.js）：待办页挑选、OCR 结果合并、批次、进度；
 *  2. 集成（book-ocr.js + book-index.js，依赖注入）：假 OCR 函数跑通
 *     「建索引 → 自动启动 OCR → 检索/读到 OCR 文本」整条链路。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-book-ocr-test-'));
process.env.MB_BOOK_INDEX_DIR = TMP_DIR;

const CORE = require('./book-ocr-core');
const B = require('./book-index');
const OCR = require('./book-ocr');

// ---------- 1. 纯逻辑 ----------

// pendingOcrPages：只挑 img 且无文本的页，升序
const chunks = [
  { p: 3, t: '正文', img: 0, ocr: 0 },
  { p: 5, t: '', img: 1, ocr: 0 },
  { p: 1, t: '', img: 1, ocr: 0 },
  { p: 7, t: 'OCR文字', img: 1, ocr: 1 },
  { p: 2, t: '正文', img: 0, ocr: 0 }
];
assert.deepEqual(CORE.pendingOcrPages(chunks), [1, 5], '待办页应只含无文本图片页且升序');

// applyOcrResult：合并文本、不动别页、空文本不改
const c5 = chunks[1];
const merged = CORE.applyOcrResult(c5, 5, '  识别出的内容  ');
assert.deepEqual(merged, { p: 5, t: '识别出的内容', img: 1, ocr: 1 });
assert.deepEqual(c5, { p: 5, t: '', img: 1, ocr: 0 }, '入参不应被修改');
assert.equal(CORE.applyOcrResult(c5, 3, 'x'), c5, '页码不符返回原引用');
assert.equal(CORE.applyOcrResult(c5, 5, '   '), c5, '空 OCR 文本不合并');

// batchesOf
assert.deepEqual(CORE.batchesOf([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
assert.deepEqual(CORE.batchesOf([1, 2, 3], 0), [[1, 2, 3]], 'size 非法回落为默认批次');

// ocrProgress
assert.deepEqual(CORE.ocrProgress(chunks), { total: 3, done: 1, pending: 2 });

// shouldAutoStart
assert.equal(CORE.shouldAutoStart({ imagePages: [1], chunks }), true);
assert.equal(CORE.shouldAutoStart({ imagePages: [7], chunks: [{ p: 7, t: 'x', img: 1, ocr: 1 }] }), false, 'OCR 已完成不自动启动');
assert.equal(CORE.shouldAutoStart(null), false);

// ---------- 2. 集成：假 PDF + 假 OCR 跑通整条链路 ----------

const FAKE_PDF = path.join(TMP_DIR, 'scan-book.pdf');
fs.writeFileSync(FAKE_PDF, 'not a real pdf, just for stat()');

const TOTAL = 10;
const BLANK = new Set([2, 4, 9]);
const OCR_TEXT = new Map([
  [2, '第二章 扫描页的 OCR 文本，包含关键词量子纠缠。'],
  [4, '第四章 扫描页的 OCR 文本，包含关键词相对论。'],
  [9, '第九章 尾页扫描内容。']
]);

B.setDeps({
  pdf: {
    async readTotalPages() { return TOTAL; },
    async readPagesText(_fp, pages) {
      return {
        ok: true,
        total: TOTAL,
        items: pages.filter((p) => !BLANK.has(p)).map((p) => ({ page: p, text: '第 ' + p + ' 页正文，提到经典力学。' }))
      };
    }
  }
});

// OCR 假实现：逐页延迟一点点，验证限速/取消路径
let ocrCalls = 0;
const ocrPagesDone = [];
OCR.setDeps({
  async ocrPageText(_fp, page) {
    ocrCalls += 1;
    await new Promise((r) => setTimeout(r, 5));
    if (OCR_TEXT.has(page)) { ocrPagesDone.push(page); return { ocr: true, text: OCR_TEXT.get(page) }; }
    return { ocr: false, error: '识别失败（模拟）' };
  }
});

const docKey = 'file:///C:/books/scan-book.pdf';

(async () => {
  const built = await B.buildIndex({ docKey, filePath: FAKE_PDF, title: '扫描书' });
  assert.equal(built.ok, true, built.error || '');
  assert.equal(built.imagePages, BLANK.size, '空文本页应标记为图片页');

  // 建索引后应自动启动 OCR（buildIndex 内部 ensureOcr）
  const job = OCR.jobs.get(docKey);
  assert.ok(job, 'buildIndex 后应自动启动 OCR 任务');
  await job.promise;

  // 索引里图片页已带上 OCR 文本
  const r = B.loadIndex(docKey);
  assert.equal(r.ok, true, r.error || '');
  for (const [p, t] of OCR_TEXT) {
    const ch = r.index.chunks.find((c) => c.p === p);
    assert.ok(ch && ch.t === t && ch.img === 1 && ch.ocr === 1, '第 ' + p + ' 页应带 OCR 文本');
  }
  assert.equal(r.index.chars > 0, true);

  // 检索能命中 OCR 文本
  const hit = B.searchBook(docKey, '量子纠缠');
  assert.equal(hit.ok, true, hit.error || '');
  assert.ok(hit.results.some((x) => x.page === 2 && x.fromOcr === 1), 'search_book 应命中 OCR 页');

  // 读取页范围应给出 OCR 文本
  const read = B.readBookPages(docKey, 2, 4);
  assert.equal(read.ok, true, read.error || '');
  assert.ok(read.text.includes('量子纠缠'), 'read_book_pages 应含 OCR 文本');
  assert.ok(read.text.includes('OCR 识别文本'), '应标注 OCR 来源');
  assert.ok(read.text.includes('相对论'), '第 4 页 OCR 文本也在范围内');

  // 第二次 ensureOcr：没有待办页，不再启动
  const again = OCR.ensureOcr({ docKey, filePath: FAKE_PDF });
  assert.equal(again.started, false, 'OCR 完成后不应重复启动');

  // ---------- 3. 取消路径 ----------
  const docKey2 = 'file:///C:/books/scan-book-2.pdf';
  const FAKE_PDF2 = path.join(TMP_DIR, 'scan-book-2.pdf');
  fs.writeFileSync(FAKE_PDF2, 'not a real pdf 2');
  const built2 = await B.buildIndex({ docKey: docKey2, filePath: FAKE_PDF2, title: '扫描书2' });
  assert.equal(built2.ok, true, built2.error || '');
  const job2 = OCR.jobs.get(docKey2);
  assert.ok(job2 && job2.running, '第二本的 OCR 应自动启动');
  OCR.stopOcr(docKey2);
  await job2.promise;
  assert.equal(job2.running, false, '取消后任务应停止');

  // 状态接口
  const st = OCR.ocrStatus(docKey);
  assert.equal(st.ok, true);
  assert.equal(st.pending, 0);

  console.log('[book-ocr] ✅ 所有断言通过');
})().catch((e) => {
  console.error('[book-ocr] FAILED:', e);
  process.exit(1);
});
