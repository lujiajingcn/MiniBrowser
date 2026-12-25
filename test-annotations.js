'use strict';

/** 标注存储 + 锚点纯逻辑单测（Node 直接跑，不需要 Electron）。 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-anno-test-'));
process.env.MB_ANNOTATIONS_DIR = TMP_DIR;

const A = require('./annotations.js');
const DOM = require('./annotation-dom.js');

function sampleItem(id, type, extra) {
  return Object.assign({
    id,
    type: type || 'highlight',
    text: '市场这只看不见的手',
    note: '',
    color: 'yellow',
    anchor: { start: 12, end: 22, prefix: '第三章 ', suffix: ' 价格机制', scrollY: 0, heading: '第三章' },
    createdAt: '2026-01-01T00:00:00.000Z'
  }, extra || {});
}

// ---------- 存储模块 ----------
assert.equal(A.getAnnotationsDir(), TMP_DIR);
const key1 = 'mb-view://markdown/C%3A%2Fbooks%2Fnote.md';
const key2 = 'file:///C:/books/crash.pdf';

const fn1 = A.docKeyToFileName(key1);
const fn2 = A.docKeyToFileName(key2);
assert.match(fn1, /^[0-9a-f]{24}\.json$/);
assert.notEqual(fn1, fn2);
assert.equal(A.docKeyToFileName(key1), fn1, '同一 docKey 文件名必须稳定');
assert.throws(() => A.docKeyToFileName(''), /不能为空/);
assert.throws(() => A.docKeyToFileName('x'.repeat(3000)), /过长/);

// 初始为空
let r = A.listAnnotations(key1);
assert.equal(r.ok, true);
assert.equal(r.items.length, 0);

// 保存四种类型
for (const [i, type] of ['highlight', 'underline', 'comment', 'bookmark'].entries()) {
  const w = A.saveAnnotation(key1, '测试文档', sampleItem('id-' + i, type, { note: type === 'comment' ? '这是一条批注' : '' }));
  assert.equal(w.ok, true, w.error || '');
}
r = A.listAnnotations(key1);
assert.equal(r.items.length, 4);
assert.equal(r.title, '测试文档');
assert.deepEqual(r.items.map((x) => x.type), ['highlight', 'underline', 'comment', 'bookmark']);
assert.equal(r.items[2].note, '这是一条批注');

// 同 id 更新，不新增
const upd = sampleItem('id-0', 'highlight', { text: '更新后的原文', note: '新批注', createdAt: '1999-01-01T00:00:00.000Z' });
assert.equal(A.saveAnnotation(key1, '测试文档', upd).ok, true);
r = A.listAnnotations(key1);
assert.equal(r.items.length, 4, '更新不应新增');
const updated = r.items.find((x) => x.id === 'id-0');
assert.equal(updated.text, '更新后的原文');
assert.equal(updated.note, '新批注');
assert.equal(updated.createdAt, '2026-01-01T00:00:00.000Z', '更新保留 createdAt');
// 锚点偏移必须是数字（字符偏移模型），不能被存成空数组 —— 回归此前 bug
assert.equal(typeof updated.anchor.start, 'number');
assert.equal(typeof updated.anchor.end, 'number');
assert.equal(updated.anchor.start, 12);
assert.equal(updated.anchor.end, 22);

// 另一个文档互不干扰
assert.equal(A.saveAnnotation(key2, 'PDF 文档', sampleItem('pdf-1', 'bookmark')).ok, true);
assert.equal(A.listAnnotations(key1).items.length, 4);
assert.equal(A.listAnnotations(key2).items.length, 1);

// 删除（幂等）
assert.equal(A.deleteAnnotation(key1, 'id-1').removed, true);
assert.equal(A.deleteAnnotation(key1, 'id-1').removed, false);
assert.equal(A.listAnnotations(key1).items.length, 3);

// 全局列表
const all = A.listAllAnnotations();
assert.equal(all.ok, true);
assert.equal(all.docs.length, 2);
assert.ok(all.docs.every((d) => /^[0-9a-f]{24}\.json$/.test(d.file)));

// 无效类型 / 缺 id 被拒
assert.equal(A.normalizeItem({ id: 'x', type: 'unknown' }), null);
assert.equal(A.normalizeItem({ type: 'highlight' }), null);
assert.equal(A.saveAnnotation(key1, 'x', { id: 'bad', type: 'nope' }).ok, false);

// 损坏文件不应被覆盖，也不应影响读取
const brokenKey = 'mb-view://epub/broken.epub';
fs.writeFileSync(A.docFilePath(brokenKey), '{ this is not json', 'utf8');
const br = A.listAnnotations(brokenKey);
assert.equal(br.ok, false);
assert.match(br.error, /损坏/);
assert.equal(fs.readFileSync(A.docFilePath(brokenKey), 'utf8'), '{ this is not json', '损坏文件未被覆盖');

// ---------- 锚点纯逻辑 ----------
const mockRoot = { textContent: '第一章 市场这只看不见的手 价格机制引导资源。' };
const anchor = {
  start: 4, end: 13,
  text: '市场这只看不见的手',
  prefix: '第一章 ',
  suffix: ' 价格机制'
};
assert.equal(DOM.anValidAnchor(anchor), true);
assert.equal(DOM.anValidAnchor({ start: 5, end: 3, text: 'x' }), false);
assert.equal(DOM.anValidAnchor({ start: 'x', end: 3, text: 'x' }), false);

// 偏移处文字一致 → 直接用原偏移
assert.deepEqual(DOM.anResolveOffsets(mockRoot, anchor), [4, 13]);

// 偏移被改坏 → 用前后文兜底重新定位
const brokenAnchor = Object.assign({}, anchor, { start: 999, end: 1008 });
assert.deepEqual(DOM.anResolveOffsets(mockRoot, brokenAnchor), [4, 13]);

// 前后文也找不到 → null（文档被大幅改动时安全降级）
assert.equal(DOM.anLocateByContext(mockRoot, {
  text: '完全不存在的文字', prefix: '不存在的前文', suffix: '不存在的后文'
}), null);

// 只给 prefix 或只给 suffix 也能定位
assert.deepEqual(DOM.anLocateByContext(mockRoot, {
  text: '市场这只看不见的手', prefix: '第一章 ', suffix: ''
}), [4, 13]);
assert.deepEqual(DOM.anLocateByContext(mockRoot, {
  text: '市场这只看不见的手', prefix: '', suffix: ' 价格机制'
}), [4, 13]);

// ---------- 问答方位定位：输入校验（成功路径需真实 DOM，见 diag-qa-locate.js） ----------
assert.equal(DOM.anLocateAnchor(null, anchor).ok, false);
assert.equal(DOM.anLocateAnchor(mockRoot, null).ok, false);
assert.equal(DOM.anLocateAnchor(mockRoot, { start: 5, end: 3, text: 'x' }).ok, false);
assert.equal(typeof DOM.anPageNear, 'function');

// ---------- 渲染 / PDF 写回共用的范围解析 ----------
// 选区书签：整段范围
assert.deepEqual(DOM.anResolveAnnoOffsets(mockRoot, {
  id: 'bm1', type: 'bookmark', text: '市场这只看不见的手',
  anchor: { start: 4, end: 13, prefix: '第一章 ', suffix: ' 价格机制', heading: '' }
}), [4, 13]);
// 视点书签：零宽锚点只标 1 字（此前写回路径会误把整段标题当成选区）
assert.deepEqual(DOM.anResolveAnnoOffsets(mockRoot, {
  id: 'bm2', type: 'bookmark', text: '第一章',
  anchor: { start: 0, end: 0, prefix: '', suffix: ' 市场', heading: '第一章' }
}), [0, 1]);
// 批注：整段范围
assert.deepEqual(DOM.anResolveAnnoOffsets(mockRoot, {
  id: 'cm1', type: 'comment', text: '市场这只看不见的手',
  anchor: { start: 4, end: 13 }
}), [4, 13]);

// ---------- 问答标记：偏移解析（成功包裹需真实 DOM，见 diag-qa-marks.js） ----------
assert.equal(DOM.anApplyQaMarks(null, []).applied, 0);
assert.equal(DOM.anClearQaMarks(null), 0);
assert.equal(DOM.anResolveQaOffsets(mockRoot, null), null);
assert.deepEqual(DOM.anResolveQaOffsets(mockRoot, {
  start: 4, end: 13, text: '市场这只看不见的手', prefix: '第一章 ', suffix: ' 价格机制'
}), [4, 13]);
// 偏移被写坏时靠前后文重定位（与标注同一口径）
assert.deepEqual(DOM.anResolveQaOffsets(mockRoot, {
  start: 9999, end: 10008, text: '市场这只看不见的手', prefix: '第一章 ', suffix: ' 价格机制'
}), [4, 13]);
// 只有 text 没有合法偏移：仍能按前后文命中
assert.deepEqual(DOM.anResolveQaOffsets(mockRoot, {
  text: '市场这只看不见的手', prefix: '第一章 ', suffix: ' 价格机制'
}), [4, 13]);
assert.equal(DOM.anResolveQaOffsets(mockRoot, { text: '不存在的句子' }), null);
assert.equal(DOM.QA_MARK_ATTR, 'data-qa-mark');
assert.equal(DOM.QA_MARK_CLASS, 'mb-qa-mark');

// ---------- 内联块同步 ----------
const preloadSrc = fs.readFileSync(path.join(__dirname, 'webview-preload.js'), 'utf8');
const domSrc = fs.readFileSync(path.join(__dirname, 'annotation-dom.js'), 'utf8');
assert.match(preloadSrc, /BEGIN INLINED annotation-dom\.js/);
assert.match(preloadSrc, /END INLINED annotation-dom\.js/);
assert.match(preloadSrc, /const anDom = \{[\s\S]*anApplyAnnotations[\s\S]*anValidAnchor/);
// 真源里每个导出都应在内联对象里出现
const exportLine = /module\.exports = \{([\s\S]*?)\n\};/.exec(domSrc);
assert.ok(exportLine, 'annotation-dom.js 找不到 module.exports');
for (const name of exportLine[1].split(',').map((s) => s.trim()).filter(Boolean)) {
  assert.match(preloadSrc, new RegExp('anDom = \\{[^}]*\\b' + name + '\\b'), '内联对象缺少 ' + name);
}

// 清理
try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }

console.log('test-annotations: ALL PASS (' + [
  'storage', 'types', 'update', 'delete', 'isolation', 'corrupt',
  'anchor', 'fallback', 'inline-sync'
].join(', ') + ')');
