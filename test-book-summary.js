'use strict';

/**
 * 摘要缓存纯逻辑单测（Node 直接跑，不需要 Electron）。
 * 用注入的假 bookIndex 模拟一本 140 页的全文索引；
 * 假 summarize 记录调用次数，验证增量：文本没变不重复调模型，变了才重算。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-book-summary-test-'));
process.env.MB_BOOK_SUMMARY_DIR = TMP_DIR;

const S = require('./book-summary.js');
assert.equal(S.getSummaryDir(), TMP_DIR);

// ---------- docKey / 文件名 ----------
const docKey = 'file:///C:/books/summary-book.pdf';
const fn = S.docKeyToFileName(docKey);
assert.match(fn, /^[0-9a-f]{24}\.json$/);
assert.equal(S.docKeyToFileName(docKey), fn, '同一 docKey 文件名稳定');
assert.notEqual(fn, S.docKeyToFileName('file:///other.pdf'));
assert.throws(() => S.docKeyToFileName(''), /不能为空/);
assert.equal(S.computeDocKey('file:///a.pdf#page=9'), 'file:///a.pdf');

// ---------- 构造假全文索引 ----------
const TOTAL = 140;
function makeIndex(pageText) {
  const chunks = [];
  for (let p = 1; p <= TOTAL; p++) {
    const t = pageText(p);
    if (t) chunks.push({ p, t, img: 0 });
    else chunks.push({ p, t: '', img: 1 });
  }
  return {
    type: 'book-index-doc', version: 1,
    docKey, filePath: docKey.replace('file://', ''), title: '摘要测试书',
    totalPages: TOTAL, mtimeMs: 1000, size: 50000, builtAt: new Date(1000).toISOString(),
    chars: chunks.reduce((n, c) => n + c.t.length, 0),
    chunks, imagePages: chunks.filter((c) => c.img).map((c) => c.p), outline: []
  };
}
let index = makeIndex((p) => '第 ' + p + ' 页正文，讨论 pointers and 内存 allocation，本章要点。');

let summarizeCalls = 0;
const fakeSummarize = async (text, kind) => {
  summarizeCalls++;
  return '【' + kind + '摘要】' + String(text || '').slice(0, 40);
};

const fakeBookIndex = {
  computeDocKey: (url) => String(url || '').split('#')[0].split('?')[0],
  loadIndex: (key) => ({ ok: true, index: key === docKey ? index : null })
};
S.setDeps({ bookIndex: fakeBookIndex, summarize: fakeSummarize });

// ---------- makeBlocks ----------
(async () => {
  const blocks = S.makeBlocks(index);
  assert.equal(blocks.length, Math.ceil(TOTAL / S.BLOCK_PAGES), '按 60 页分块');
  assert.ok(blocks[0].hash && blocks[0].hash.length === 64, '每块有原文 hash');
  assert.ok(blocks[0].text.length > 0, '块含正文');

  // ---------- extractive 兜底 ----------
  const ex = S.extractive('  一段  文字 '.repeat(100));
  assert.ok(ex.length <= 400, '抽取式摘要有长度上限');
  assert.equal(S.extractive('   '), '（此段没有可提取的文字，可能是图片页）');

  // ---------- 首次构建：所有块都生成 ----------
  const r1 = await S.buildSummary({ docKey });
  assert.equal(r1.ok, true, '首次构建成功');
  assert.equal(r1.blockCount, blocks.length);
  assert.equal(r1.generatedCount, blocks.length, '首次所有块都生成');
  assert.equal(r1.reusedCount, 0);
  assert.ok(r1.hasDigest);
  const callsAfterFirst = summarizeCalls;
  assert.ok(callsAfterFirst > 0, '调用了摘要函数');

  // ---------- 状态 ready ----------
  let st = S.getStatus(docKey);
  assert.equal(st.status, 'ready');
  assert.equal(st.hasDigest, true);
  assert.equal(st.blockCount, blocks.length);

  // ---------- 二次构建：文本未变，零模型调用 ----------
  const r2 = await S.buildSummary({ docKey });
  assert.equal(r2.ok, true);
  assert.equal(r2.reusedCount, blocks.length, '文本未变全部复用');
  assert.equal(r2.generatedCount, 0, '不重复调模型');
  assert.equal(summarizeCalls, callsAfterFirst, '摘要函数未被再次调用');

  // ---------- 增量：只改一块的文本 ----------
  const changedPage = 70; // 落在第 2 块(61-120)
  index = makeIndex((p) => p === changedPage
    ? '第 ' + p + ' 页【重大修订】全新的内容 quantum computing 量子计算。'
    : '第 ' + p + ' 页正文，讨论 pointers and 内存 allocation，本章要点。');
  const before = summarizeCalls;
  const r3 = await S.buildSummary({ docKey });
  assert.equal(r3.ok, true);
  assert.equal(r3.reusedCount, blocks.length - 1, '只有 1 块变化，其余复用');
  assert.equal(r3.generatedCount, 1, '只重算变化的 1 块');
  assert.equal(summarizeCalls, before + 1 + 1, '块重算 1 次 + digest 重算 1 次');

  // ---------- getDigest ----------
  const dg = S.getDigest(docKey);
  assert.equal(dg.ok, true);
  assert.ok(dg.digest.length > 0, '有整书摘要');
  assert.equal(dg.chapters.length, blocks.length, '含各章块概览');

  // ---------- getBlockSummary 按页范围 ----------
  const bs = S.getBlockSummary(docKey, { docKey, start: 65, end: 75 });
  assert.equal(bs.ok, true);
  assert.equal(bs.blocks.length, 1, '页码落在变化的第 2 块');
  assert.ok(bs.blocks[0].summary.indexOf('quantum') >= 0 || bs.blocks[0].summary.indexOf('摘要') >= 0);

  // ---------- getBlockSummary 按主题（无命中）----------
  const bs2 = S.getBlockSummary(docKey, { docKey, topic: '完全不存在的主题xyz' });
  assert.equal(bs2.ok, true);
  assert.equal(bs2.blocks.length, 0);

  // ---------- 无模型时抽取式兜底 ----------
  const docKey2 = 'file:///C:/books/no-model.pdf';
  const fakeBookIndex2 = {
    computeDocKey: (url) => String(url || '').split('#')[0],
    loadIndex: (key) => ({ ok: true, index: key === docKey2 ? Object.assign({}, index, { docKey: docKey2 }) : null })
  };
  S.setDeps({ bookIndex: fakeBookIndex2, summarize: null });
  const r4 = await S.buildSummary({ docKey: docKey2 });
  assert.equal(r4.ok, true);
  assert.equal(r4.mode, 'extractive', '无模型时用抽取式');
  const dg2 = S.getDigest(docKey2);
  assert.ok(dg2.digest.length > 0, '抽取式也能产出摘要');

  // ---------- 损坏文件不覆盖（用从未构建过的 docKey，内存无缓存）----------
  const corruptKey = 'file:///C:/books/corrupt.pdf';
  fs.writeFileSync(S.summaryFilePath(corruptKey), '{not json', 'utf8');
  const bad = S.loadSummary(corruptKey);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /损坏/);

  // ---------- 清除 ----------
  const cl = await S.clearSummary(docKey2);
  assert.equal(cl.ok, true);
  assert.equal(S.getStatus(docKey2).status, 'none', '清除后状态为 none');

  console.log('book-summary tests passed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
