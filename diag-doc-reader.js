'use strict';

/**
 * mb-view 文档接入阅读模式 诊断（electron diag-doc-reader.js）。
 *
 * 验证：Markdown 与 EPUB（mb-view 转换通道产出的 HTML）都能进入阅读模式，
 * 目录（TOC）能列出章节——EPUB 用 toc.ncx 映射的 data-mb-chapter 章节名，
 * Markdown 用 h1~h4 标题；排版选项与退出行为与网页路径一致。
 * 转换产物用 data: URL 加载，DOM 形态与 mb-view:// 通道一致（同一 renderDocument）。
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const BR = String.fromCharCode(10);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const failures = [];
function check(name, ok, extra) {
  console.log((ok ? '  OK  ' : '  FAIL ') + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name);
}

const PARA = '这一段是文档正文，用于验证阅读模式的正文抽取与目录生成。' +
  '段落要有足够长度，超过两百字的最小阈值，阅读模式才肯打开视图。' +
  '本地文档和网页在这里走的是同一套抽取逻辑，段落、句读、标题结构决定了得分。' +
  '再补一句日常的话把长度撑起来，避免因为太短而被判定为提取失败。';

const MD = [
  '# 测试手册',
  '',
  PARA, PARA,
  '',
  '## 小节甲 排版',
  '',
  PARA,
  '',
  '## 小节乙 朗读',
  '',
  PARA
].join('\n');

function buildEpub() {
  const { writeZip } = require('./zip-writer');
  const container = '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
  const opf = '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>诊断测试书</dc:title><dc:identifier id="uid">urn:uuid:diag</dc:identifier></metadata>' +
    '<manifest>' +
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
    '<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>' +
    '</manifest>' +
    '<spine toc="ncx"><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>';
  const ncx = '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>' +
    '<navPoint id="n1" playOrder="1"><navLabel><text>第一卷 启程</text></navLabel><content src="ch1.xhtml"/></navPoint>' +
    '<navPoint id="n2" playOrder="2"><navLabel><text>第二卷 归途</text></navLabel><content src="ch2.xhtml"/></navPoint>' +
    '</navMap></ncx>';
  const ch1 = '<html><body><h2>第一章正文标题</h2><p>' + PARA + '</p><p>' + PARA + '</p></body></html>';
  const ch2 = '<html><body><h2>第二章正文标题</h2><p>' + PARA + '</p><p>' + PARA + '</p></body></html>';
  return writeZip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', container],
    ['OEBPS/content.opf', opf],
    ['OEBPS/toc.ncx', ncx],
    ['OEBPS/ch1.xhtml', ch1],
    ['OEBPS/ch2.xhtml', ch2]
  ]);
}

async function testDoc(win, label, html, expectTitles) {
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(400);
  const src = fs.readFileSync(path.join(ROOT, 'reader-mode.js'), 'utf8');
  await win.webContents.executeJavaScript(src, true);
  await wait(150);

  const entered = JSON.parse(await win.webContents.executeJavaScript(
    'JSON.stringify(window.__mbReaderMode.enter({}))', true));
  check(label + '：enter() 进入阅读模式', entered && entered.ok === true, entered);

  const view = JSON.parse(await win.webContents.executeJavaScript(
    '(function(){var b=document.getElementById("mb-reader-toc-btn");if(b)b.click();' +
    'var p=document.getElementById("mb-reader-toc");' +
    'return JSON.stringify({root:!!document.getElementById("mb-reader-root"),' +
    'hidden:p?p.classList.contains("hidden"):null,' +
    'items:p?Array.prototype.map.call(p.querySelectorAll(".mb-rm-toc-item"),function(x){return x.textContent.trim();}):[]});})()', true));
  check(label + '：目录面板展开', view.root === true && view.hidden === false, view);
  for (const t of expectTitles) {
    check(label + '：目录含「' + t + '」', view.items.some((x) => x.indexOf(t) >= 0), view.items);
  }

  const exited = await win.webContents.executeJavaScript(
    '(function(){window.__mbReaderMode.exit();return document.getElementById("mb-reader-root")===null;})()', true);
  check(label + '：退出后视图拆除', exited === true);
  await win.webContents.executeJavaScript('delete window.__mbReaderMode; delete window.__mbReaderInjected;', true);
}

async function main() {
  console.log(BR + '========== mb-view 文档 × 阅读模式 诊断 ==========');
  if (!app.isReady()) await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 820,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false }
  });

  const cc = require('./content-convert');

  // Markdown（mb-view://markdown 通道产物）
  const mdHtml = cc.renderDocument('markdown', MD, { filename: '手册.md', filePath: 'C:/docs/手册.md' });
  await testDoc(win, 'Markdown', mdHtml, ['测试手册', '小节甲', '小节乙']);

  // EPUB（mb-view://epub 通道产物；章节名来自 toc.ncx）
  const epubHtml = cc.renderDocument('epub', buildEpub(), { filename: '测试书.epub' });
  await testDoc(win, 'EPUB', epubHtml, ['第一卷 启程', '第二卷 归途', '第二章正文标题']);

  try { win.destroy(); } catch (_) {}
  console.log(BR + '========== 结果 ==========');
  if (failures.length) {
    console.log('失败 ' + failures.length + ' 项：\n  - ' + failures.join('\n  - '));
    process.exitCode = 1;
  } else {
    console.log('全部通过');
  }
  app.quit();
}

main().catch((e) => { console.error(e); process.exit(1); });
