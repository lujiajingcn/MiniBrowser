'use strict';

/**
 * 跨文档库全文检索单测（Node 直接跑，不需要 Electron）。
 * 造两份索引（一份含 OCR 图片页文本），验证跨库命中、排序与片段。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-book-search-test-'));
process.env.MB_BOOK_INDEX_DIR = TMP_DIR;

const B = require('./book-index');
const S = require('./book-search-all');

function writeIdx(docKey, title, filePath, chunks, totalPages) {
  const index = {
    type: 'book-index-doc',
    version: 1,
    docKey,
    filePath,
    title,
    totalPages: totalPages || chunks.length,
    mtimeMs: 1,
    size: 1,
    builtAt: '2027-01-01T00:00:00.000Z',
    chars: chunks.reduce((s, c) => s + (c.t || '').length, 0),
    chunks,
    imagePages: chunks.filter((c) => c.img).map((c) => c.p),
    outline: []
  };
  const w = B.writeIndex(docKey, index);
  assert.equal(w.ok, true, w.error || '');
}

(async () => {
  writeIdx('file:///a/物理.pdf', '普通物理', 'C:/a/物理.pdf', [
    { p: 1, t: '第一章 经典力学基础，先谈量子纠缠的历史。', img: 0, ocr: 0 },
    { p: 2, t: '第二章 量子纠缠与贝尔不等式。', img: 0, ocr: 0 }
  ]);
  writeIdx('file:///b/扫描.pdf', '扫描讲义', 'C:/b/扫描.pdf', [
    { p: 1, t: '', img: 1, ocr: 0 },
    { p: 2, t: 'OCR：量子纠缠现象的说明。', img: 1, ocr: 1 }
  ]);
  writeIdx('file:///c/无关.pdf', '无关文档', 'C:/c/无关.pdf', [
    { p: 1, t: '这里讲的是烹调方法。', img: 0, ocr: 0 }
  ]);
  // 损坏文件：应被跳过
  fs.writeFileSync(path.join(TMP_DIR, 'broken.json'), '{not json');

  const r = S.searchAll('量子纠缠');
  assert.equal(r.ok, true, r.error || '');
  assert.equal(r.docsScanned, 3, '损坏文件跳过，扫描 3 个有效索引');
  assert.equal(r.docs.length, 2, '两本相关书命中');
  assert.equal(r.docs[0].title, '普通物理', '命中页数多的排前');
  assert.equal(r.docs[0].totalHits, 2, '普通物理两页命中');
  assert.equal(r.docs[1].title, '扫描讲义');
  assert.ok(r.docs[1].hits[0].page === 2, '扫描讲义命中 OCR 页');
  assert.ok(r.docs[1].hits[0].snippet.includes('量子纠缠'), '片段含关键词');
  assert.equal(r.docs[1].hits[0].fromOcr, 1, 'OCR 命中要标注来源');

  // 单词查询 / 空查询
  const r2 = S.searchAll('经典力学');
  assert.equal(r2.ok, true);
  assert.equal(r2.docs.length, 1);
  assert.equal(r2.docs[0].docKey, 'file:///a/物理.pdf');
  const r3 = S.searchAll('   ');
  assert.equal(r3.ok, false, '空检索词应报错');

  // matchIndexObject 纯逻辑：无命中返回 null
  assert.equal(S.matchIndexObject({ docKey: 'x', chunks: [{ p: 1, t: 'abc', img: 0, ocr: 0 }] },
    B.queryTerms('zzz')), null);

  console.log('[book-search-all] ✅ 所有断言通过');
})().catch((e) => {
  console.error('[book-search-all] FAILED:', e);
  process.exit(1);
});
