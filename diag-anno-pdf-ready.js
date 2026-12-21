'use strict';
/**
 * 回归：本地 PDF 的标注入口必须等文档加载完成才出现。
 *
 * 背景：PDF 阅读器是**逐页**建文本层的（pdf-viewer.js），全部页建完才发
 * mb-pdf-text-ready。标注锚点是「全文字符偏移」——文档没建完时点的「书签」，
 * 锚点落在半成品 DOM 上，等全文渲染完再跳就落到别的页去了。
 * 所以：mb-view://pdf/ 的文档在 mb-anno-text-ready 之前不显示标注入口。
 *
 * 验证：
 *  1. 文本层建好之前，宿主的标注入口必须一直是隐藏的；
 *  2. mb-pdf-text-ready 到达后，标注入口必须自动出现；
 *  3. 就绪后捕获的书签，锚点必须落在当前页正文上（不是文档开头）。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-anno-pdf-ready.js
 * 结果：%TEMP%/mb-anno-pdf-ready/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-anno-pdf-ready');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
// registerSchemesAsPrivileged 必须在 app ready 之前调用
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGES = 24;   // 页数够多，文本层构建期才够长，能观察到「未就绪」窗口
const result = {
  at: new Date().toISOString(),
  beforeReady: [],
  fabHiddenWhileNotReady: true,
  fabVisibleAfterReady: false,
  viewerReady: false,
  bookmark: null,
  errors: [],
  pass: false
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
function finish(code) {
  save();
  setTimeout(() => app.exit(code || 0), 200);
}
setTimeout(() => { result.errors.push('watchdog'); finish(1); }, 150000);

// 注入宿主/渲染层的多行脚本一律用数组拼，避免多行单引号字符串
const L = (arr) => arr.join('\n');

const SNIPPET_STATE = L([
  '(() => {',
  '  const fab = document.getElementById("mb-anno-fab");',
  '  const LD = window.MbLocalDocUI;',
  '  const snap = LD ? LD.snapshot() : null;',
  '  return {',
  '    hidden: fab ? fab.classList.contains("hidden") : null,',
  '    local: !!(snap && snap.local),',
  '    pdf: !!(snap && snap.pdf)',
  '  };',
  '})()'
]);

const SNIPPET_FAB = L([
  '(() => {',
  '  const fab = document.getElementById("mb-anno-fab");',
  '  return { hidden: fab ? fab.classList.contains("hidden") : null };',
  '})()'
]);

app.whenReady().then(async () => {
  cp.registerHandler(protocol);
  require('./annotations.js').setupAnnotations();

  let guest = null;
  app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

  const win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.loadFile(path.join(ROOT, 'index.html'));
  await sleep(1500);
  const js = (code) => win.webContents.executeJavaScript(code);

  // 多页 PDF fixture：每页正文不同，便于验证书签锚点落在哪一页
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    ['<html><body>'].concat(Array.from({ length: PAGES }, (_, i) =>
      '<h1>第' + (i + 1) + '章 测试标题</h1>' +
      '<p style="font-size:20px">第' + (i + 1) + '章的正文内容 MARKER' + (i + 1) +
      ' 用于验证书签锚点定位。</p>' +
      (i < PAGES - 1 ? '<div style="page-break-before:always"></div>' : '')
    )).concat(['</body></html>']).join('')
  ));
  const pdfPath = path.join(OUT_DIR, 'many.pdf');
  fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
  maker.destroy();

  const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;

  const CREATE_WV = L([
    '(() => {',
    '  const c = document.getElementById("webview-container");',
    '  document.querySelectorAll("webview").forEach((w) => w.classList.remove("active"));',
    '  const wv = document.createElement("webview");',
    '  wv.id = "diag-doc";',
    '  wv.className = "active";',
    '  wv.setAttribute("src", ' + JSON.stringify(viewerUrl) + ');',
    '  wv.setAttribute("preload", ' + JSON.stringify(preloadUrl) + ');',
    '  wv.style.cssText = "position:absolute;left:0;top:0;width:900px;height:720px;display:flex";',
    '  c.appendChild(wv);',
    '  window.__bmAnchor = null;',
    '  wv.addEventListener("ipc-message", (e) => {',
    '    if (e.channel === "mb-anno-bookmark-captured") {',
    '      window.__bmAnchor = (e.args && e.args[0] ? e.args[0].anchor : null);',
    '    }',
    '  });',
    '  return true;',
    '})()'
  ]);
  await js(CREATE_WV);

  // 轮询：文本层建好之前，标注入口必须始终隐藏
  for (let i = 0; i < 200; i++) {
    await sleep(150);
    let ready = false;
    try {
      const st = await guest.executeJavaScript(
        'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
      );
      ready = !!(st && st.ready);
    } catch (_) { /* loading */ }
    let fabHidden = null;
    let isLocal = false;
    try {
      const s = await js(SNIPPET_STATE);
      fabHidden = s && s.hidden;
      isLocal = !!(s && s.local);
    } catch (_) { /* ignore */ }
    if (fabHidden === null) continue;
    if (!ready) {
      result.beforeReady.push({ hidden: fabHidden, local: isLocal });
      if (isLocal && fabHidden === false) result.fabHiddenWhileNotReady = false;
    } else {
      result.viewerReady = true;
      break;
    }
  }

  // 就绪后：标注入口必须自动出现
  await sleep(900);
  try {
    const s = await js(SNIPPET_FAB);
    result.fabVisibleAfterReady = !!(s && s.hidden === false);
  } catch (_) { /* ignore */ }

  // 就绪后捕获书签：锚点必须落在当前页正文，而不是文档开头
  try {
    await guest.executeJavaScript('window.__mbPdfViewer.goToPage(7); true');
    await sleep(1200);
    await js('document.getElementById("diag-doc").send("mb-anno-capture-bookmark"); true');
    await sleep(700);
    const a = await js('window.__bmAnchor || null');
    result.bookmark = a ? {
      start: a.start,
      text: String(a.text || '').slice(0, 60),
      anchorText: String(a.anchorText || '').slice(0, 60),
      scrollY: a.scrollY
    } : null;
  } catch (e) {
    result.errors.push('bookmark: ' + ((e && e.message) || String(e)));
  }

  const fails = [];
  if (!result.viewerReady) fails.push('阅读器未就绪');
  if (!result.beforeReady.length) fails.push('没有观察到「未就绪」窗口，无法验证');
  if (!result.fabHiddenWhileNotReady) fails.push('文本层未建好时标注入口就露出来了');
  if (!result.fabVisibleAfterReady) fails.push('就绪后标注入口没有出现');
  if (!result.bookmark) fails.push('没有捕获到书签锚点');
  else if (!/第7章|MARKER7/.test(result.bookmark.text + result.bookmark.anchorText)) {
    fails.push('书签锚点没落在第 7 页：' + JSON.stringify(result.bookmark));
  }
  result.pass = fails.length === 0;
  result.fails = fails;
  console.log('DIAG_ANNO_PDF_READY ' + JSON.stringify({
    pass: result.pass,
    fails: fails,
    notReadyObservations: result.beforeReady.length,
    fabVisibleAfterReady: result.fabVisibleAfterReady,
    bookmark: result.bookmark
  }));
  finish(result.pass ? 0 : 1);
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  finish(1);
});
