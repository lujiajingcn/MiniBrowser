'use strict';
/**
 * 文档转换通道单测：node test-doc-convert.js
 *
 * 两部分：
 *  1. 纯逻辑断言（不依赖外部文件）：扩展名分类、CSV 解析、RTF 中文转义、PalmDOC 回引；
 *  2. 真实样本端到端：优先使用 AudioBook / FileWrapper 工程里的样本，
 *     样本目录不存在时打印 SKIP 而不是失败，保证工程可独立跑测试。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const localFile = require('./local-file');
const contentConvert = require('./content-convert');
const docConvert = require('./doc-convert');

// ---------- 1. 分类与注册 ----------
for (const ext of ['epub', 'mobi', 'azw', 'azw3', 'docx', 'xlsx', 'pptx', 'rtf', 'csv']) {
  assert.strictEqual(localFile.classifyFile('C:/docs/book.' + ext).mode, 'tab', ext + ' 应可打开');
  assert.strictEqual(contentConvert.isConvertible(ext), true, ext + ' 应走转换通道');
  assert.strictEqual(contentConvert.isBinaryKind(ext), true, ext + ' 应按二进制读取');
  assert.ok(localFile.OPEN_FILTERS.some((g) => g.extensions.includes(ext)), ext + ' 应出现在文件框过滤器');
}
for (const ext of ['zip', 'rar', 'doc', 'xls', 'ppt', 'odt']) {
  assert.strictEqual(localFile.classifyFile('C:/docs/a.' + ext).mode, 'rejected', ext + ' 应拒绝');
}
assert.strictEqual(contentConvert.kindOf('EPUB'), 'epub');
assert.strictEqual(contentConvert.isConvertible('pdf'), false);
assert.strictEqual(contentConvert.isBinaryKind('markdown'), false);

// ---------- 2. CSV 解析（引号、逗号、换行、GBK 探测） ----------
const csvRows = docConvert.parseCsv('姓名,备注\r\n"张,三","说""你好"""\r\n李四,最后\n');
assert.deepStrictEqual(csvRows[0], ['姓名', '备注']);
assert.deepStrictEqual(csvRows[1], ['张,三', '说"你好"']);
assert.deepStrictEqual(csvRows[2], ['李四', '最后']);
const gbk = Buffer.concat([
  Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]), // GBK "张三"
  Buffer.from(',age\n'),
  Buffer.from([0xc0, 0xee, 0xcb, 0xc4]), // GBK "李四"
  Buffer.from(',20')
]);
const csvHtml = docConvert.CONVERTERS.csv(gbk, { filename: '名单.csv' }).bodyHtml;
assert.ok(csvHtml.includes('张三') && csvHtml.includes('李四'), 'GBK CSV 应正确解码');

// ---------- 3. RTF 的 \uN 中文转义与样式 ----------
const rtf = Buffer.from('{\\rtf1\\ansi {\\fonttbl{\\f0 SimSun;}} \\u20013?\\u25991? \\par {\\b 粗体} {\\i 斜体}}');
const rtfHtml = docConvert.rtfToHtml(rtf);
assert.ok(rtfHtml.includes('中文'), 'RTF \\uN 应还原为中文且丢弃回退的 ?');
assert.ok(rtfHtml.includes('<strong>粗体</strong>'), 'RTF 粗体应还原为标签');
assert.ok(rtfHtml.includes('<em>斜体</em>'), 'RTF 斜体应还原为标签');
assert.ok(!rtfHtml.includes('SimSun'), '字体表不应泄漏到正文');

// ---------- 4. PalmDOC 回引（distance=1, length=3） ----------
const palmAsm = Buffer.from([0x41, 0x03, 0x42, 0x43, 0x44, 0x80, 0x08]);
const palmOut = docConvert.palmDocDecompress(palmAsm, 4096).toString('latin1');
assert.strictEqual(palmOut, 'ABCDDDD', 'PalmDOC 回引应逐字节引用已扩展输出');

// ---------- 5. 真实样本端到端（存在才跑） ----------
const FW = 'E:/study_lujiajing/WorkSpace_FileWrapper/FileWrapper/tests/fixtures/';
const AB = 'E:/study_lujiajing/WorkSpace_AudioBook/测试电子书copy/';
const MOBI_FIX = 'E:/study_lujiajing/WorkSpace_AudioBook/AudioBook/AudioBook/AudioBookPlayer/app/src/test/resources/mobi/';

function checkSample(kind, file, needle) {
  if (!fs.existsSync(file)) {
    console.log('  SKIP（样本不存在）:', path.basename(file));
    return;
  }
  const buf = fs.readFileSync(file);
  const result = contentConvert.renderDocument(kind, buf, { filename: path.basename(file), filePath: file });
  assert.ok(result.includes('<!doctype html>'), path.basename(file) + ' 应产出完整 HTML');
  assert.ok(result.includes("script-src 'none'"), path.basename(file) + ' 必须保留 CSP');
  assert.ok(result.includes(needle), path.basename(file) + ' 应包含正文：' + needle);
  console.log('  OK:', path.basename(file), '(' + buf.length + ' bytes → ' + result.length + ' chars)');
}

console.log('[doc-convert] 真实样本验证：');
checkSample('epub', FW + 'sample.epub', '第一章 冒烟');
checkSample('docx', FW + 'basic.docx', '一级标题');
checkSample('docx', FW + 'chinese.docx', '中文样式标题');
checkSample('xlsx', FW + 'sample.xlsx', '张三');
checkSample('pptx', FW + 'sample.pptx', 'PPTX 冒烟标题');
checkSample('rtf', FW + 'sample.rtf', '第一章 RTF 冒烟');
checkSample('mobi', MOBI_FIX + 'sample_a.mobi', '测试');
checkSample('mobi', AB + '时间机器.mobi', '时间游客');
checkSample('csv', 'E:/study_lujiajing/WorkSpace_AudioBook/AudioBook/agent_outputs/_dict_build/ecdict.csv', '');

// 损坏样本：必须给明确错误，不能静默产出空文档。
const broken = FW + 'broken.docx';
if (fs.existsSync(broken)) {
  assert.throws(
    () => docConvert.CONVERTERS.docx(fs.readFileSync(broken), { filename: 'broken.docx' }),
    /DOCX|ZIP|中央目录|损坏|越界|条目/
  );
  console.log('  OK: broken.docx 已按预期拒绝');
}

console.log('[doc-convert] ✅ 所有断言通过');
