'use strict';

/** 标注写回副本的纯逻辑单测（Node 直接跑，不需要 Electron / GUI）。 */

const assert = require('node:assert/strict');
const path = require('node:path');
const W = require('./annotations-writeback.js');
const { writeZip } = require('./zip-writer.js');
const { readZip } = require('./zip-reader.js');
const pdfLib = require('./vendor/pdf-lib/pdf-lib.min.js');

function item(id, type, text, start, end, extra) {
  return Object.assign({
    id,
    type,
    text,
    note: '',
    anchor: { start, end, prefix: '', suffix: '', scrollY: 0, heading: '' }
  }, extra || {});
}

// ---------------- 编码 ----------------
{
  const src = Buffer.from('中文测试', 'utf8');
  const d = W.decodeSource(src, 'gbk');
  assert.equal(d.text, '中文测试');
  assert.equal(d.encoding, 'utf8');
  const gbk = require('./vendor/iconv-lite').encode('中文测试', 'gbk');
  const d2 = W.decodeSource(gbk, 'gbk');
  assert.equal(d2.text, '中文测试');
  assert.equal(d2.encoding, 'gbk');
  assert.equal(W.encodeSource(d2.text, d2.encoding).toString('hex'), gbk.toString('hex'));
}

// ---------------- 定位 ----------------
{
  const full = '第一章 市场的价格机制在运转。';
  const it = item('a', 'highlight', '价格机制', 7, 11);
  assert.deepEqual(W.locate(full, it), { start: 7, end: 11 });

  // 偏移失效 → 前后文定位
  const moved = item('b', 'highlight', '价格机制', 999, 1003, {
    anchor: { start: 999, end: 1003, prefix: '市场的', suffix: '在运转' }
  });
  assert.deepEqual(W.locate(full, moved), { start: 7, end: 11 });

  // 空白不一致 → compact 兜底
  assert.deepEqual(W.locate('第一章 市场的 价格 机制在运转。', it), { start: 8, end: 13 });

  assert.equal(W.locate(full, item('c', 'highlight', '不存在的文字', 0, 5)), null);
}

// ---------------- HTML 文本映射 ----------------
{
  const html = '<p>第一章 <em>价格</em>机制</p>';
  const tm = W.htmlTextMap(html);
  assert.equal(tm.text, '第一章 价格机制');
  assert.equal(tm.text[tm.map.length - 1], '制');
}

// ---------------- TXT 写回 ----------------
{
  const src = Buffer.from('第一章 市场的价格机制在运转。', 'utf8');
  const r = W.writeTextLike(src, 'txt', [item('a', 'highlight', '价格机制', 6, 10)], 'utf8');
  assert.equal(r.buffer.toString('utf8'), '第一章 市场的==价格机制==在运转。');
  assert.equal(r.report[0].status, 'ok');

  // 重叠标注只写第一条
  const two = [item('a', 'highlight', '价格机制', 6, 10), item('b', 'underline', '价格机制', 6, 10)];
  const r2 = W.writeTextLike(src, 'txt', two, 'utf8');
  assert.equal(r2.report[1].status, 'skipped');
}

// ---------------- HTML 写回 ----------------
{
  const src = Buffer.from('<p>第一章 市场的价格机制在运转。</p>', 'utf8');
  const r = W.writeTextLike(src, 'html', [item('a', 'highlight', '价格机制', 6, 10)], 'utf8');
  assert.match(r.buffer.toString('utf8'), /<mark data-mb-anno="highlight">价格机制<\/mark>/);
}

// ---------------- EPUB 写回 ----------------
{
  const xhtml = '<html><body><p>第一章 市场的价格机制在运转。</p></body></html>';
  const zip = new Map([
    ['META-INF/container.xml', Buffer.from('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')],
    ['OEBPS/content.opf', Buffer.from('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata/><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>')],
    ['OEBPS/ch1.xhtml', Buffer.from(xhtml, 'utf8')]
  ]);
  const r = W.writeEpub(writeZip(zip), [item('a', 'highlight', '价格机制', 6, 10)]);
  assert.equal(r.report[0].status, 'ok');
  const out = readZip(r.buffer).entries;
  assert.deepEqual(Array.from(out.keys()).sort(), Array.from(zip.keys()).sort());
  assert.match(out.get('OEBPS/ch1.xhtml').toString('utf8'), /<mark data-mb-anno="highlight">价格机制<\/mark>/);
}

// ---------------- DOCX 写回 ----------------
{
  const docXml = '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>第一章 市场的价格机制在运转。</w:t></w:r></w:p></w:body></w:document>';
  const zip = new Map([
    ['word/document.xml', Buffer.from(docXml, 'utf8')],
    ['[Content_Types].xml', Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')],
    ['word/_rels/document.xml.rels', Buffer.from('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')]
  ]);
  const cmt = item('c', 'comment', '在运转', 11, 14, { note: '这里的机制很关键' });
  const r = W.writeDocx(writeZip(zip), [item('a', 'highlight', '价格机制', 6, 10), cmt]);
  assert.equal(r.report.filter((x) => x.status === 'ok').length, 2);
  const out = readZip(r.buffer).entries;
  const xml = out.get('word/document.xml').toString('utf8');
  assert.match(xml, /<w:highlight w:val="yellow"\/>/);
  assert.match(xml, /<w:commentRangeStart w:id="2"\/>/);
  assert.match(xml, /<w:commentReference w:id="2"\/>/);
  assert.match(out.get('word/comments.xml').toString('utf8'), /这里的机制很关键/);
  assert.match(out.get('[Content_Types].xml').toString('utf8'), /comments\.xml/);
}

// ---------------- PDF 写回 ----------------
(async () => {
  const doc = await pdfLib.PDFDocument.create();
  doc.addPage([400, 700]);
  const bytes = await doc.save({ useObjectStreams: false });
  const r = await W.writePdf(Buffer.from(bytes), [
    item('a', 'highlight', '价格机制', 0, 4),
    item('b', 'comment', '价格机制', 0, 4, { note: '批注内容' }),
    item('c', 'bookmark', '价格机制', 0, 4, { note: '书签说明' }),
    item('d', 'underline', '价格机制', 0, 4)
  ], [
    { id: 'a', page: 1, quads: [[20, 680, 90, 680, 20, 660, 90, 660]] },
    // 跨两行：必须合成一个注释，不能拆成两枚（否则浏览器画两枚图标）
    { id: 'b', page: 1, quads: [[20, 640, 90, 640, 20, 620, 90, 620], [20, 610, 70, 610, 20, 590, 70, 590]] },
    { id: 'c', page: 1, quads: [[20, 600, 90, 600, 20, 580, 90, 580]] },
    { id: 'd', page: 1, quads: [[20, 560, 90, 560, 20, 540, 90, 540]] }
  ]);
  assert.equal(r.report.filter((x) => x.status === 'ok').length, 4);
  const check = await pdfLib.PDFDocument.load(r.buffer);
  const annots = check.getPage(0).node.Annots();
  assert.ok(annots, 'PDF 应含 /Annots');
  assert.equal(annots.size(), 4);
  // 四类都必须是文本标记注释（保留选区），批注/书签不再是便利贴图标
  const subs = [];
  const quadCounts = [];
  for (let i = 0; i < annots.size(); i++) {
    const a = annots.lookup(i);
    subs.push(a.get(pdfLib.PDFName.of('Subtype')).decodeText());
    quadCounts.push(a.get(pdfLib.PDFName.of('QuadPoints')).size() / 8);
    assert.equal(a.get(pdfLib.PDFName.of('Name')), undefined, '不应再写 /Name 便利贴图标');
  }
  assert.deepEqual(subs, ['Highlight', 'Highlight', 'Highlight', 'Underline']);
  // 跨两行的批注只生成一个注释，QuadPoints 含两个 quad
  assert.deepEqual(quadCounts, [1, 2, 1, 1]);
  // 书签不写 Contents（避免浏览器画图标）；批注保留
  assert.equal(annots.lookup(2).get(pdfLib.PDFName.of('Contents')).decodeText(), '');
  assert.equal(annots.lookup(1).get(pdfLib.PDFName.of('Contents')).decodeText(), '批注内容');

  // 无坐标时逐条 skipped，不抛错
  const r2 = await W.writePdf(Buffer.from(bytes), [item('x', 'underline', '价格机制', 0, 4)], []);
  assert.equal(r2.report[0].status, 'skipped');

  // ---------------- docKey 解析 ----------------
  const s1 = W.parseSource('mb-view://docx/C%3A%2Fbooks%2Fa.docx');
  assert.equal(s1.ext, 'docx');
  assert.equal(path.basename(s1.filePath), 'a.docx');
  const s2 = W.parseSource('file:///C:/books/a.pdf');
  assert.equal(s2.ext, 'pdf');
  assert.equal(W.parseSource('https://example.com/a.pdf'), null);
  assert.equal(W.isSupportedSource({ ext: 'pdf' }).ok, true);
  assert.equal(W.isSupportedSource({ ext: 'xlsx' }).ok, false);

  console.log('[writeback] 所有断言通过');
})().catch((e) => {
  console.error('[writeback] 测试失败:', e);
  process.exitCode = 1;
});
