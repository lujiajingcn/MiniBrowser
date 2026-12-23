'use strict';

/**
 * 文档库核心逻辑测试（不依赖 Electron 主进程）：
 *  - 支持 PDF / 单文件转换文档，拒绝其它类型
 *  - 保存副本后删除原文件，仍能按文档库条目解析出可打开 URL
 *  - 同内容去重、文件名清洗、索引持久化
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = path.join(os.tmpdir(), 'mb-doc-library-test-' + process.pid);
process.env.MB_DOC_LIBRARY_DIR = path.join(TMP, 'library');
const lib = require('./doc-library.js');

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'src'), { recursive: true });
  const mdSrc = path.join(TMP, 'src', '我的 笔记.md');
  fs.writeFileSync(mdSrc, '# 标题\n\n正文内容\n', 'utf8');
  const pdfSrc = path.join(TMP, 'src', 'book.pdf');
  fs.writeFileSync(pdfSrc, Buffer.from('%PDF-1.4\nfake pdf bytes\n'));

  // 支持/不支持类型判定
  assert.equal(lib.kindOfExt('pdf'), 'pdf');
  assert.equal(lib.kindOfExt('md'), 'markdown');
  assert.equal(lib.kindOfExt('docx'), 'docx');
  assert.equal(lib.kindOfExt('html'), '');
  assert.equal(lib.kindOfExt('zip'), '');

  // 保存 Markdown 副本
  const r1 = await lib.saveCopy({ filePath: mdSrc });
  assert.equal(r1.ok, true);
  assert.equal(r1.already, false);
  assert.match(r1.entry.id, /^[a-f0-9]{32}$/);
  assert.equal(r1.entry.name, '我的 笔记.md');
  assert.equal(r1.entry.exists, true);
  assert.ok(fs.existsSync(r1.entry.path));
  assert.equal(fs.readFileSync(r1.entry.path, 'utf8'), '# 标题\n\n正文内容\n');

  // 同内容再次保存应去重
  const r2 = await lib.saveCopy({ filePath: mdSrc });
  assert.equal(r2.ok, true);
  assert.equal(r2.already, true);
  assert.equal(r2.entry.id, r1.entry.id);
  assert.equal(lib.listDocs().docs.length, 1);

  // 删除原文件后从文档库打开
  fs.unlinkSync(mdSrc);
  const opened = lib.openDoc(r1.entry.id);
  assert.equal(opened.ok, true);
  assert.ok(opened.url.startsWith('mb-view://markdown/'));
  assert.ok(opened.url.includes('?mbKey='));
  const storedPath = decodeURIComponent(opened.url.replace(/^mb-view:\/\/markdown\//, '').split('?')[0]);
  assert.ok(fs.existsSync(storedPath));
  assert.equal(lib.mbKeyOfUrl(opened.url), decodeURIComponent(opened.url.split('?mbKey=')[1]));

  // PDF 副本：文档库 URL 同样携带原 docKey
  const p1 = await lib.saveCopy({ filePath: pdfSrc });
  assert.equal(p1.ok, true);
  assert.equal(p1.entry.kind, 'pdf');
  fs.unlinkSync(pdfSrc);
  const pOpen = lib.openDoc(p1.entry.id);
  assert.equal(pOpen.ok, true);
  assert.ok(pOpen.url.startsWith('mb-view://pdf/'));
  assert.ok(pOpen.url.includes('?mbKey='));
  const docKey = lib.mbKeyOfUrl(pOpen.url);
  assert.ok(docKey.startsWith('file:///') && docKey.endsWith('book.pdf'));

  // 不支持的类型被拒绝
  const htmlSrc = path.join(TMP, 'src', 'x.html');
  fs.writeFileSync(htmlSrc, '<html></html>');
  const bad = await lib.saveCopy({ filePath: htmlSrc });
  assert.equal(bad.ok, false);

  // 索引持久化：重新从 index.json 读取仍可见
  const listed = lib.listDocs();
  assert.equal(listed.docs.length, 2);
  assert.ok(listed.docs.every((d) => d.exists));

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('test-doc-library ALL PASS');
})().catch((e) => {
  console.error(e);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(1);
});
