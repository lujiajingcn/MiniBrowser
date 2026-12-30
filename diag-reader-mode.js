'use strict';
/**
 * 阅读模式新能力（排版选项 / 朗读切句 / 目录 / 页内搜索）的诊断。
 *
 * 验证：进入阅读模式、正文切句、目录面板、页内搜索、applyOptions 热更新、退出清理。
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const BR = String.fromCharCode(10);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const failures = [];
const report = [];
function say(line) {
  report.push(line);
  console.log(line);
}
function check(name, ok, extra) {
  say((ok ? '  OK  ' : '  FAIL ') + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
}
function flushReport() {
  try {
    fs.writeFileSync(path.join(ROOT, 'diag-reader-report.txt'), report.join(BR) + BR, 'utf8');
  } catch (_) { /* 写不出来就算了，终端里还有一份 */ }
}

const PARA = '阅读模式会把网页正文抽出来，覆盖一层干净的阅读视图。' +
  '这一段用于验证正文抽取与切句逻辑，长度必须超过最小字数阈值，否则阅读模式不会打开。' +
  '句子应当按句末标点切开，句号后面跟空白才算一句结束。';

const ARTICLE = [
  '<article>',
  '<h1>标题：阅读模式新能力</h1>',
  '<p>' + PARA + '</p>',
  '<h2>第一节</h2>',
  '<p>' + PARA + '</p>',
  '<h3>小节</h3>',
  '<p>搜索关键词出现在这里，用于验证页内查找。' + PARA + '</p>',
  '<h2>第二节</h2>',
  '<p>' + PARA + '</p>',
  '<figure><img src="https://example.com/a.png" alt="图"><figcaption>图注</figcaption></figure>',
  '<pre><code>const x = 1;</code></pre>',
  '</article>'
].join('');

async function main() {
  console.log(BR + '========== 阅读模式新能力 诊断 ==========');
  if (!app.isReady()) await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 820,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>测试文章</title></head><body>' + ARTICLE + '</body></html>';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(500);

  const src = fs.readFileSync(path.join(ROOT, 'reader-mode.js'), 'utf8');
  await win.webContents.executeJavaScript(src, true);
  await wait(200);

  const hasApi = await win.webContents.executeJavaScript('!!window.__mbReaderMode');
  check('阅读模式脚本注入后暴露 __mbReaderMode', hasApi === true);

  const entered = await win.webContents.executeJavaScript(
    'JSON.stringify(window.__mbReaderMode.enter({theme:"sepia",fontSize:20,fontFamily:"sans",maxWidth:720,lineHeight:2.0,paragraphGap:1.8,textIndent:2,justify:true,columns:2,hideImages:true}))',
    true);
  const enterRes = JSON.parse(entered || '{}');
  check('enter() 成功进入阅读模式', enterRes.ok === true, enterRes);
  await wait(200);

  const view = JSON.parse(await win.webContents.executeJavaScript(
    '(function(){var r=document.getElementById("mb-reader-root");return JSON.stringify({' +
    'hasRoot:!!r, on:document.documentElement.classList.contains("mb-reader-on"),' +
    'bodyHidden:getComputedStyle(document.body).display==="none",' +
    'theme:r?r.getAttribute("data-theme"):"", columns:r?r.getAttribute("data-columns"):"",' +
    'images:r?r.getAttribute("data-images"):"",' +
    'lh:r?r.style.getPropertyValue("--mb-rm-lh"):"", ps:r?r.style.getPropertyValue("--mb-rm-ps"):"",' +
    'indent:r?r.style.getPropertyValue("--mb-rm-indent"):"", align:r?r.style.getPropertyValue("--mb-rm-align"):"",' +
    'cols:r?r.style.getPropertyValue("--mb-rm-cols"):"", mw:r?r.style.getPropertyValue("--mb-rm-mw"):"",' +
    'sents:document.querySelectorAll(".mb-rm-sent").length,' +
    'firstSent:(document.querySelector(".mb-rm-sent")||{}).textContent||"",' +
    'toolbar:document.querySelectorAll("#mb-reader-bar button").length,' +
    'ended:Array.prototype.filter.call(document.querySelectorAll(".mb-rm-sent"),function(s){return /[。！？!?]$/.test(String(s.textContent||""));}).length' +
    '});})()', true));
  check('阅读视图已生成且原页面被隐藏', view.hasRoot === true && view.on === true && view.bodyHidden === true, view);
  check('排版参数写入 data 属性与 CSS 变量',
    view.theme === 'sepia' && view.columns === '2' && view.images === 'hidden' &&
    view.lh === '2' && view.ps === '1.8em' && view.indent === '2em' && view.align === 'justify' && view.cols === '2',
    view);
  check('双栏时栏宽自动加宽到 980 以上', Number(String(view.mw).replace('px','')) >= 980, view.mw);
  check('正文已切成句子 span', view.sents > 0, view.sents);
  check('有以句末标点收尾的句子', view.ended >= 5, { ended: view.ended, firstSent: view.firstSent });
  check('工具栏有 目录/搜索/朗读/退出 四个按钮', view.toolbar === 4, view.toolbar);

  const toc = JSON.parse(await win.webContents.executeJavaScript(
    '(function(){var b=document.getElementById("mb-reader-toc-btn");b.click();var p=document.getElementById("mb-reader-toc");' +
    'return JSON.stringify({hidden:p.classList.contains("hidden"), items:p.querySelectorAll(".mb-rm-toc-item").length,' +
    'first:(p.querySelector(".mb-rm-toc-item")||{}).textContent||""});})()', true));
  check('目录面板可展开并列出标题', toc.hidden === false && toc.items >= 4, toc);

  const search = JSON.parse(await win.webContents.executeJavaScript(
    'JSON.stringify({count:window.__mbReaderMode.search("搜索关键词"),marks:document.querySelectorAll("mark.mb-rm-hit").length,' +
    'info:(document.getElementById("mb-reader-search-info")||{}).textContent||""})', true));
  check('页内搜索命中并高亮', search.count >= 1 && search.marks === search.count, search);
  check('搜索计数显示为 当前/总数', String(search.info).indexOf('/') > 0, search.info);

  const cleared = JSON.parse(await win.webContents.executeJavaScript(
    'JSON.stringify({count:window.__mbReaderMode.search(""),marks:document.querySelectorAll("mark.mb-rm-hit").length})', true));
  check('清空搜索后高亮被移除', cleared.count === 0 && cleared.marks === 0, cleared);

  const applied = await win.webContents.executeJavaScript(
    '(function(){window.__mbReaderMode.applyOptions({theme:"light",fontSize:17,fontFamily:"serif",maxWidth:860,lineHeight:1.6,paragraphGap:0.6,textIndent:0,justify:false,columns:1,hideImages:false});' +
    'var r=document.getElementById("mb-reader-root");var a=document.getElementById("mb-reader-article");' +
    'return {lh:r.style.getPropertyValue("--mb-rm-lh"),cols:r.getAttribute("data-columns"),' +
    'images:r.getAttribute("data-images"),fs:r.style.getPropertyValue("--mb-rm-fs"),' +
    'computed:getComputedStyle(a).lineHeight};})()', true);
  check('applyOptions 可热更新排版', applied.lh === '1.6' && applied.cols === '1' && applied.images === 'shown' && applied.fs === '17px', applied);

  const tts = JSON.parse(await win.webContents.executeJavaScript(
    'JSON.stringify((function(){var ok=!!(window.speechSynthesis&&window.speechSynthesis.speak);' +
    'if(!ok) return JSON.stringify({supported:false});' +
    'var r=window.__mbReaderMode.speak({rate:1});return JSON.stringify({supported:true,res:r});})())', true));
  if (tts.supported) check('朗读接口可用且返回句数', tts.res && tts.res.ok === true && tts.res.count > 0, tts);
  else say('  SKIP 当前环境没有 speechSynthesis，跳过朗读检查');

  const exited = await win.webContents.executeJavaScript(
    '(function(){window.__mbReaderMode.exit();return {' +
    'root:!!document.getElementById("mb-reader-root"),on:document.documentElement.classList.contains("mb-reader-on"),' +
    'body:getComputedStyle(document.body).display};})()', true);
  check('退出阅读模式后视图被拆除', exited.root === false && exited.on === false && exited.body !== 'none', exited);

  try { win.destroy(); } catch (_) {}
  say(BR + '========== 结果 ==========');
  if (failures.length) {
    say('失败 ' + failures.length + ' 项：' + BR + '  - ' + failures.join(BR + '  - '));
    process.exitCode = 1;
  } else {
    say('全部通过');
  }
  flushReport();
  app.exit(process.exitCode || 0);
}

main().catch((e) => {
  const msg = '诊断脚本异常: ' + String((e && e.stack) || e);
  try { fs.writeFileSync(path.join(ROOT, 'diag-reader-report.txt'), msg + BR, 'utf8'); } catch (_) {}
  console.error(msg);
  app.exit(1);
});
