'use strict';

/**
 * 本地文档状态 UI（全文索引 + 摘要）合并后的端到端诊断（Electron）。
 *
 * 验证合并后的 book-status-ui.js：
 *  1. 只注入一份共享样式，两个徽标都出现且初次轮询显示构建进度
 *  2. 就绪态文案：索引（含 OCR 进度与页数说明）、摘要（分块数与整书概览）
 *  3. 点击可展开/收起信息卡；未就绪点击触发 ensure/build，已就绪点击不触发
 *  4. 待更新、不可用态文案；window.mbBookIndexUI / mbBookSummaryUI 导出保留
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE npx electron --disable-gpu --no-sandbox diag-book-status-ui.js
 * 结果：%TEMP%/mb-book-status-ui-diag/result.json
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-book-status-ui-diag');
const HOST_HTML = path.join(ROOT, '__book_status_ui_diag_host.html');
const DOC_PDF = path.join(OUT_DIR, 'doc.pdf');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const mock = {
  index: { ok: true, status: 'building', progress: 0.42, totalPages: 0, imagePages: 0, ocr: { done: 0, total: 0, pending: 0 } },
  summary: { ok: true, status: 'building', progress: 0.5 },
  ensureCalls: 0,
  buildCalls: 0,
  ensurePayload: null,
  buildPayload: null
};

const result = {
  at: new Date().toISOString(),
  checks: {},
  errors: [],
  pass: false
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(DOC_PDF, '%PDF-1.4\n% diag fixture\n', 'ascii');
  const docUrl = pathToFileURL(DOC_PDF).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>book status ui diag</title>',
    '<style>webview{position:absolute;left:0;top:0;width:900px;height:650px}</style></head><body>',
    '<webview id="doc" class="active" src="' + docUrl + '"></webview>',
    '</body></html>'
  ].join(''), 'utf8');
}

function cleanupFixtures() {
  try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
}

function setupIpc() {
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-progress-get': async () => ({ ok: true, record: null }),
    'mb-progress-save': async () => ({ ok: true }),
    'mb-dict-lookup': async () => ({ ok: false, error: '诊断不调用词典' }),
    'mb-dict-translate': async () => ({ ok: false, error: '诊断不调用模型' }),
    'mb-book-index-status': async () => clone(mock.index),
    'mb-book-index-ensure': async (_e, payload) => { mock.ensureCalls += 1; mock.ensurePayload = payload; return { ok: true }; },
    'mb-book-summary-status': async () => clone(mock.summary),
    'mb-book-summary-build': async (_e, payload) => { mock.buildCalls += 1; mock.buildPayload = payload; return { ok: true }; }
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

function snapshot(win) {
  return win.webContents.executeJavaScript([
    '(function(){',
    '  var badge = function(id){',
    '    var c = document.getElementById(id);',
    '    if (!c) return null;',
    '    var r = c.closest(\'.mb-bs-root\');',
    '    var t = c.querySelector(\'.txt\');',
    '    var bar = r ? r.querySelector(\'.mb-bs-bar\') : null;',
    '    var info = r ? r.querySelector(\'.mb-bs-info\') : null;',
    '    return { text: t ? t.textContent : \'\', cls: c.className,',
    '      rootVisible: !!(r && !r.classList.contains(\'hidden\')),',
    '      barVisible: !!(bar && !bar.classList.contains(\'hidden\')),',
    '      infoVisible: !!(info && !info.classList.contains(\'hidden\')),',
    '      infoHtml: info ? info.innerHTML : \'\' };',
    '  };',
    '  return {',
    '    sharedStyles: document.querySelectorAll(\'style#mb-book-status-style\').length,',
    '    oldStyles: document.querySelectorAll(\'style#mb-book-index-style,style#mb-book-summary-style\').length,',
    '    index: badge(\'mb-book-index-chip\'),',
    '    summary: badge(\'mb-book-summary-chip\'),',
    '    hasIndexApi: !!(window.mbBookIndexUI && typeof window.mbBookIndexUI.refresh === \'function\' && typeof window.mbBookIndexUI.getKey === \'function\'),',
    '    hasSummaryApi: !!(window.mbBookSummaryUI && typeof window.mbBookSummaryUI.refresh === \'function\' && typeof window.mbBookSummaryUI.getKey === \'function\'),',
    '    key: window.mbBookIndexUI ? window.mbBookIndexUI.getKey() : \'\'',
    '  };',
    '})()'
  ].join(''));
}

function click(win, id) {
  return win.webContents.executeJavaScript('(function(){var e=document.getElementById(' + JSON.stringify(id) + ');if(e)e.click();return !!e;})()');
}

function refresh(win) {
  return win.webContents.executeJavaScript('(function(){if(window.mbBookIndexUI)window.mbBookIndexUI.refresh();if(window.mbBookSummaryUI)window.mbBookSummaryUI.refresh();return true;})()');
}

app.whenReady().then(async () => {
  let win = null;
  const C = result.checks;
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
    await sleep(1500);

    // A. 初次轮询：两个徽标都显示构建进度，共享样式只有一份
    let s = await snapshot(win);
    C.injected = s.sharedStyles === 1 && s.oldStyles === 0 &&
      s.hasIndexApi === true && s.hasSummaryApi === true && s.key.indexOf('doc.pdf') >= 0;
    C.building = s.index.text === '全文索引 42%' && s.index.barVisible === true &&
      s.index.rootVisible === true && s.index.cls.indexOf('building') >= 0 &&
      s.summary.text === '摘要 50%' && s.summary.barVisible === true && s.summary.rootVisible === true;

    // B. 就绪态：索引带 OCR 进度与页数说明；摘要带分块数与概览
    mock.index = { ok: true, status: 'ready', totalPages: 10, imagePages: 2, ocr: { done: 1, total: 3, pending: 2 } };
    mock.summary = { ok: true, status: 'ready', hasDigest: true, stats: { blockCount: 7 } };
    await refresh(win);
    await sleep(500);
    s = await snapshot(win);
    C.readyIndex = s.index.text === '全文索引 已就绪 · OCR 1/3' && s.index.cls.indexOf('ready') >= 0 &&
      s.index.barVisible === false && s.index.infoHtml.indexOf('已索引 <b>10</b> 页') >= 0 &&
      s.index.infoHtml.indexOf('图片页 OCR 后台进行中：1/3') >= 0;
    C.readySummary = s.summary.text === '摘要 已就绪' &&
      s.summary.infoHtml.indexOf('已缓存 <b>7</b> 个分块摘要（含整书概览）') >= 0;

    // C. 已就绪时点击只开合信息卡，不触发 ensure / build
    await click(win, 'mb-book-index-chip');
    await click(win, 'mb-book-summary-chip');
    await sleep(400);
    s = await snapshot(win);
    C.readyClickNoBuild = s.index.infoVisible === true && s.summary.infoVisible === true &&
      mock.ensureCalls === 0 && mock.buildCalls === 0;
    await click(win, 'mb-book-index-chip');
    await click(win, 'mb-book-summary-chip');
    await sleep(300);
    s = await snapshot(win);
    C.clickCollapse = s.index.infoVisible === false && s.summary.infoVisible === false;

    // D. 未建立 / 待更新：点击应触发构建
    mock.index = { ok: true, status: 'idle' };
    mock.summary = { ok: true, status: 'stale' };
    await refresh(win);
    await sleep(500);
    s = await snapshot(win);
    C.notReady = s.index.text === '全文索引 未建立' &&
      s.index.infoHtml.indexOf('全文索引未建立') >= 0 &&
      s.summary.text === '摘要 待更新' &&
      s.summary.infoHtml.indexOf('文档已变化') >= 0;
    await click(win, 'mb-book-index-chip');
    await click(win, 'mb-book-summary-chip');
    await sleep(500);
    C.clickBuilds = mock.ensureCalls === 1 && mock.buildCalls === 1 &&
      !!mock.ensurePayload && mock.ensurePayload.docKey === s.key && !!mock.ensurePayload.filePath &&
      !!mock.buildPayload && mock.buildPayload.docKey === s.key && !!mock.buildPayload.filePath;

    // E. 不可用态文案
    mock.index = { ok: false, error: 'boom' };
    mock.summary = { ok: false, error: 'boom' };
    await refresh(win);
    await sleep(500);
    s = await snapshot(win);
    C.unavailable = s.index.text === '全文索引 不可用' && s.summary.text === '摘要 不可用' &&
      s.index.rootVisible === true && s.summary.rootVisible === true;
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    result.pass = result.errors.length === 0 && Object.values(C).length > 0 &&
      Object.values(C).every((v) => v === true);
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
    } catch (_) { /* ignore */ }
    console.log('DIAG_BOOK_STATUS_UI_RESULT ' + JSON.stringify(result));
    cleanupFixtures();
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
