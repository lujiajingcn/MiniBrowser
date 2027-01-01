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

// ---------- 4b. CBZ：自然排序 + macOS 垃圾条目跳过 ----------
const { writeZip } = require('./zip-writer');
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]); // 假 PNG 头
const cbzBuf = writeZip([
  ['pages/p10.png', png],
  ['pages/p2.png', png],
  ['pages/p1.png', png],
  ['__MACOSX/pages/._p2.png', png],
  ['pages/._p2.png', png],
  ['pages/cover.jpg', png]
]);
const cbzHtml = docConvert.CONVERTERS.cbz(cbzBuf, { filename: 'comic.cbz' }).bodyHtml;
const cbzPositions = ['第 1 页', '第 2 页', '第 3 页', '第 4 页'].map((s) => cbzHtml.indexOf(s));
assert.ok(cbzPositions.every((i) => i >= 0), 'CBZ 四张有效图片都应渲染：' + cbzPositions.join(','));
assert.ok(cbzPositions[0] < cbzPositions[1] && cbzPositions[1] < cbzPositions[2],
  'CBZ 应按自然排序渲染（p1 → p2 → p10）');
assert.ok(cbzHtml.includes('data:image/png;base64,'), 'PNG 应内嵌为 data URI');
assert.ok(!cbzHtml.includes('第 5 页'), 'macOS 垃圾条目不应算作页面');
const cbzTitle = docConvert.CONVERTERS.cbz(cbzBuf, { filename: 'comic.cbz' }).title;
assert.strictEqual(cbzTitle, 'comic.cbz');
assert.throws(() => docConvert.CONVERTERS.cbz(writeZip([['a.txt', Buffer.from('x')]]), {}),
  /没有可显示的图片/, '无图片 CBZ 应明确报错');

// ---------- 4c. FB2：标题/章节/行内标签/gzip ----------
const fb2Xml = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">' +
  '<description><title-info><book-title>测试之书</book-title></title-info></description>' +
  '<body><section><title><p>第一章 冒烟</p></title>' +
  '<p>这是<emphasis>斜体</emphasis>与<strong>粗体</strong>的一段。</p>' +
  '<empty-line/><p>第二段 &amp; 实体。</p></section>' +
  '<section><title><p>第二章</p></title><p>结尾。</p></section></body>' +
  '<body name="notes"><section><title><p>注释</p></title><p>脚注不应出现</p></section></body>' +
  '</FictionBook>'
);
const fb2Out = docConvert.CONVERTERS.fb2(fb2Xml, { filename: 'book.fb2' });
assert.strictEqual(fb2Out.title, '测试之书', 'FB2 书名取自 book-title');
assert.ok(fb2Out.bodyHtml.includes('<h2>第一章 冒烟</h2>'), 'FB2 章节标题应映射为 h2');
assert.ok(fb2Out.bodyHtml.includes('<h2>第二章</h2>'), 'FB2 多章节都应映射');
assert.ok(fb2Out.bodyHtml.includes('<em>斜体</em>') && fb2Out.bodyHtml.includes('<strong>粗体</strong>'),
  'FB2 行内样式应映射');
assert.ok(fb2Out.bodyHtml.includes('第二段 &amp; 实体。'), 'XML 实体应原样保留（HTML 兼容）');
assert.ok(!fb2Out.bodyHtml.includes('脚注不应出现'), 'notes body 应被跳过');
const fb2Gz = docConvert.CONVERTERS.fb2(require('node:zlib').gzipSync(fb2Xml), { filename: 'book.fb2.gz' });
assert.ok(fb2Gz.bodyHtml.includes('<h2>第一章 冒烟</h2>'), 'gzip 压缩的 FB2 应自动解压');
assert.throws(() => docConvert.CONVERTERS.fb2(Buffer.from('<html>not fb2</html>'), {}),
  /不是有效的 FB2/, '非 FB2 内容应明确报错');
assert.throws(() => docConvert.CONVERTERS.fb2(
  Buffer.from('<FictionBook><description><title-info><book-title>t</book-title></title-info></description><body></body></FictionBook>'),
  {}), /没有可显示的文字/, '空正文 FB2 应明确报错');

// ---------- 4d. 新格式进入统一通道 ----------
for (const ext of ['cbz', 'fb2']) {
  assert.strictEqual(localFile.classifyFile('C:/docs/x.' + ext).mode, 'tab', ext + ' 应可打开');
  assert.strictEqual(contentConvert.isConvertible(ext), true, ext + ' 应走转换通道');
  assert.strictEqual(contentConvert.isBinaryKind(ext), true, ext + ' 应按二进制读取');
  assert.ok(localFile.OPEN_FILTERS.some((g) => g.extensions.includes(ext)), ext + ' 应出现在文件框过滤器');
  assert.strictEqual(contentConvert.kindOf(ext), ext);
}

// ---------- 4e. EPUB toc.ncx → data-mb-chapter（阅读模式目录数据源） ----------
const epubZip = writeZip([
  ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ['OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>目录测试书</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>'],
  ['OEBPS/toc.ncx', '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1" playOrder="1"><navLabel><text>第一卷 启程</text></navLabel><content src="ch1.xhtml"/></navPoint><navPoint id="n2" playOrder="2"><navLabel><text>第二卷 归途</text></navLabel><content src="ch2.xhtml"/></navPoint></navMap></ncx>'],
  ['OEBPS/ch1.xhtml', '<html><body><h2>章内标题甲</h2><p>内容内容</p></body></html>'],
  ['OEBPS/ch2.xhtml', '<html><body><p>无标题章节只有正文</p></body></html>']
]);
const epubHtml = docConvert.CONVERTERS.epub(epubZip, { filename: 'toc-test.epub' }).bodyHtml;
assert.ok(epubHtml.includes('data-mb-chapter="第一卷 启程"'), 'ncx 标题应写入 data-mb-chapter（ch1）');
assert.ok(epubHtml.includes('data-mb-chapter="第二卷 归途"'), 'ncx 标题应写入 data-mb-chapter（ch2）');
assert.ok(!epubHtml.includes('OEBPS/OEBPS'), '目录路径不得双重拼接（曾出现的回归）');
assert.ok(!epubHtml.includes('data-mb-chapter="章内标题甲"'), 'ncx 命中时不再回退到 h2 文本');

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
