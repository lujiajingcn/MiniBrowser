'use strict';

/**
 * 本地文档伴读 UI 可见性端到端诊断（Electron）。
 *
 * 验证所有文档伴读按钮/卡片只在当前激活标签是本地文档时出现：
 *  1. 激活本地 PDF：标注按钮、全文索引、摘要、阅读进度、词典卡片可见
 *  2. 切到网页标签：全部隐藏
 *  3. 切回本地 PDF：全部恢复（词典需重新划词）
 *
 * 运行：electron --no-sandbox diag-local-doc-ui.js
 * 结果：%TEMP%/mb-local-doc-ui-diag/result.json
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-local-doc-ui-diag');
const HOST_HTML = path.join(ROOT, '__local_doc_ui_diag_host.html');
const DOC_PDF = path.join(OUT_DIR, 'doc.pdf');
const WEB_HTML = path.join(OUT_DIR, 'web.html');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const result = {
  at: new Date().toISOString(),
  helper: false,
  local: {},
  localState: null,
  localDebug: null,
  web: {},
  restored: {},
  dismissed: {},
  reselected: {},
  errors: [],
  pass: false
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // 宿主 UI 只关心 URL 与 .active，PDF 内容无需真的可解析。
  fs.writeFileSync(DOC_PDF, '%PDF-1.4\n% diag fixture\n', 'ascii');
  fs.writeFileSync(WEB_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>web</title></head>',
    '<body><p>这是一个网页样本，不应出现文档伴读按钮。</p></body></html>'
  ].join(''), 'utf8');

  const docUrl = pathToFileURL(DOC_PDF).href;
  const webUrl = pathToFileURL(WEB_HTML).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>local doc ui diag</title>',
    '<style>webview{position:absolute;left:0;top:0;width:900px;height:650px}',
    'webview:not(.active){display:none}</style></head><body>',
    '<webview id="doc" class="active" src="' + docUrl + '"></webview>',
    '<webview id="web" src="' + webUrl + '"></webview>',
    '</body></html>'
  ].join(''), 'utf8');
}

function cleanupFixtures() {
  try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
}

function setupIpc() {
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-progress-get': async () => ({
      ok: true,
      record: { mode: 'scroll', scrollY: 120, ratio: 0.2, totalMs: 60000, openCount: 2, updatedAt: new Date().toISOString() }
    }),
    'mb-progress-save': async () => ({ ok: true }),
    'mb-book-index-status': async () => ({ ok: true, status: 'ready', totalPages: 10, imagePages: 0 }),
    'mb-book-index-ensure': async () => ({ ok: true }),
    'mb-book-summary-status': async () => ({ ok: true, status: 'ready', stats: { blockCount: 2 } }),
    'mb-book-summary-build': async () => ({ ok: true }),
    'mb-dict-lookup': async (_e, word) => ({
      ok: true, found: true, word,
      entries: [{ phonetic: 'æpl', translation: '苹果', tags: ['CET4'] }]
    }),
    'mb-dict-translate': async () => ({ ok: false, error: '诊断不调用模型' })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

function snapshot(win) {
  return win.webContents.executeJavaScript([
    '(function(){',
    '  var v = function(sel){var e=document.querySelector(sel);return !!e && !e.classList.contains("hidden");};',
    '  var d = document.getElementById("mb-dict-card");',
    '  return {',
    '    helper: !!window.MbLocalDocUI,',
    '    fab: v("#mb-anno-fab"),',
    '    bookIndex: v("#mb-book-index-root"),',
    '    bookSummary: v("#mb-book-summary-root"),',
    '    progress: v("#mb-progress-root"),',
    '    dict: !!d && d.classList.contains("mb-dict-show")',
    '  };',
    '})()'
  ].join(''));
}

function setActive(win, id) {
  return win.webContents.executeJavaScript([
    '(function(){',
    '  var ids=["doc","web"];',
    '  for (var i=0;i<ids.length;i++){',
    '    var el=document.getElementById(ids[i]);',
    '    if (el) el.classList.toggle("active", ids[i]===' + JSON.stringify(id) + ');',
    '  }',
    '})()'
  ].join(''));
}

function fireSelection(win, id) {
  return win.webContents.executeJavaScript([
    '(function(){',
    '  var wv=document.getElementById(' + JSON.stringify(id) + ');',
    '  if (!wv) return false;',
    '  var e=new CustomEvent("ipc-message");',
    '  e.channel="mb-anno-selection";',
    '  e.args=[{anchor:{text:"apple"},x:20,y:120}];',
    '  wv.dispatchEvent(e);',
    '  return true;',
    '})()'
  ].join(''));
}

// 文档内容区左键 mousedown：webview-preload 会经 mb-page-pointer-down 通道转发，
// 这里直接驱动真实的 ipc-message 分支，验证词典卡片在点别处时收起。
function firePagePointerDown(win, id) {
  return win.webContents.executeJavaScript([
    '(function(){',
    '  var wv=document.getElementById(' + JSON.stringify(id) + ');',
    '  if (!wv) return false;',
    '  var e=new CustomEvent("ipc-message");',
    '  e.channel="mb-page-pointer-down";',
    '  e.args=[{}];',
    '  wv.dispatchEvent(e);',
    '  return true;',
    '})()'
  ].join(''));
}

app.whenReady().then(async () => {
  let win = null;
  try {
    setupIpc();
    writeFixtures();
    win = new BrowserWindow({
      width: 1000,
      height: 800,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, 'preload.js'),
        webviewTag: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    await win.loadFile(HOST_HTML);
    await sleep(1200);

    result.helper = await win.webContents.executeJavaScript('!!window.MbLocalDocUI');

    await fireSelection(win, 'doc');
    await sleep(500);
    result.local = await snapshot(win);
    result.localState = await win.webContents.executeJavaScript([
      '(function(){var s=window.MbLocalDocUI.snapshot();',
      'return {local:s.local,url:s.url,key:s.key,active:!!s.webview&&s.webview.classList.contains("active")};})()'
    ].join(''));
    result.localDebug = await win.webContents.executeJavaScript([
      '(function(){return {',
      '  anno: window.mbAnnotations ? window.mbAnnotations.getDocKey() : null,',
      '  progress: window.mbReadingProgress ? window.mbReadingProgress.getDocKey() : null,',
      '  record: !!(window.mbReadingProgress && window.mbReadingProgress.getRecord())',
      '};})()'
    ].join(''));

    await setActive(win, 'web');
    await sleep(500);
    result.web = await snapshot(win);

    await setActive(win, 'doc');
    await sleep(500);
    await fireSelection(win, 'doc');
    await sleep(500);
    result.restored = await snapshot(win);

    // 点文档内容区其它位置 → 词典卡片应收起（高亮/下划线工具栏走同一套外部点击收起逻辑）
    await firePagePointerDown(win, 'doc');
    await sleep(400);
    result.dismissed = await snapshot(win);

    // 再划一次词 → 卡片应重新弹出，确认收起不会破坏后续划词
    await fireSelection(win, 'doc');
    await sleep(500);
    result.reselected = await snapshot(win);
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    const shown = (s) => s.fab === true && s.bookIndex === true && s.bookSummary === true &&
      s.progress === true && s.dict === true;
    const hidden = (s) => s.fab === false && s.bookIndex === false && s.bookSummary === false &&
      s.progress === false && s.dict === false;
    result.pass = result.helper === true &&
      shown(result.local) && hidden(result.web) && shown(result.restored) &&
      result.dismissed.dict === false && result.reselected.dict === true &&
      result.errors.length === 0;
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
    } catch (_) { /* ignore */ }
    console.log('DIAG_LOCAL_DOC_UI_RESULT ' + JSON.stringify({
      pass: result.pass,
      helper: result.helper,
      local: result.local,
      localState: result.localState,
      localDebug: result.localDebug,
      web: result.web,
      restored: result.restored,
      dismissed: result.dismissed,
      reselected: result.reselected,
      errors: result.errors
    }));
    cleanupFixtures();
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
