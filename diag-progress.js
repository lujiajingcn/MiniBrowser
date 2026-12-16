'use strict';

/**
 * 阅读进度与续读端到端诊断（Electron）。
 *
 * 验证四件事：
 *  1. 宿主 preload 成功注入阅读进度 UI（#mb-progress-root / window.mbReadingProgress）
 *  2. guest 滚动后经 IPC 落盘，主进程能读到 scrollY / ratio
 *  3. 重新加载文档后 guest 自动滚回上次位置（恢复链路）
 *  4. 清除进度走回收站，文件从 ReadingProgress/ 消失
 *
 * 运行：electron --no-sandbox diag-progress.js
 * 结果：%TEMP%/mb-progress-diag/result.json
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-progress-diag');
const HOST_HTML = path.join(ROOT, '__progress_diag_host.html');
const DOC_HTML = path.join(OUT_DIR, 'doc.html');
const STORE_DIR = path.join(OUT_DIR, 'store');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_READING_PROGRESS_DIR = STORE_DIR;

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const paras = [];
  for (let i = 1; i <= 120; i++) {
    paras.push('<p>第 ' + i + ' 段：这是用于阅读进度诊断的长文档内容，' +
      '每一段都足够长，确保页面出现滚动条。</p>');
  }
  fs.writeFileSync(DOC_HTML, [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<title>进度诊断文档</title>',
    '<style>body{font:16px/2 sans-serif;max-width:700px;margin:0 auto}</style>',
    '</head><body><h1>第一章 进度诊断</h1>', paras.join(''), '</body></html>'
  ].join(''), 'utf8');

  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>progress diag host</title></head><body>',
    '<webview id="wv" src="' + pathToFileURL(DOC_HTML).href + '" preload="' + preloadUrl + '" ',
    'style="position:absolute;left:0;top:0;width:900px;height:700px"></webview>',
    '</body></html>'
  ].join(''), 'utf8');
}

function cleanupFixtures() {
  try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function guestEval(guest, code) {
  return await Promise.race([
    guest.executeJavaScript(code),
    new Promise((_, rej) => setTimeout(() => rej(new Error('guestEval 超时')), 8000))
  ]);
}

function buildResult() {
  return {
    at: new Date().toISOString(),
    uiInjected: false,
    pdfHashReady: false,
    saved: null,
    hostRecord: null,
    restoredScrollY: -1,
    pageRestoreUrl: '',
    cleared: false,
    errors: [],
    pass: false
  };
}

function saveResult(result) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
  } catch (e) {
    console.error('DIAG_PROGRESS_RESULT_SAVE_FAIL ' + e.message);
  }
}

app.whenReady().then(async () => {
  const result = buildResult();
  const P = require('./reading-progress');
  P.setupReadingProgress();
  // 标注 UI 也被 preload 注入，给它一个安全的空实现，避免诊断日志被 reject 干扰
  for (const ch of ['mb-anno-list', 'mb-anno-save', 'mb-anno-delete',
    'mb-anno-list-all', 'mb-anno-export', 'mb-anno-reveal']) {
    if (!ipcMain.listeners(ch).length) ipcMain.handle(ch, () => ({ ok: true, items: [] }));
  }

  let guestReadyResolve;
  const guestReady = new Promise((r) => { guestReadyResolve = r; });
  let guest = null;
  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') {
      guest = wc;
      wc.once('did-finish-load', () => guestReadyResolve());
    }
  });

  const win = new BrowserWindow({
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

  try {
    writeFixtures();
    await win.loadFile(HOST_HTML);
    await guestReady;
    await sleep(700);

    // 1. UI 注入
    try {
      result.uiInjected = await Promise.race([
        win.webContents.executeJavaScript(
          "!!(window.__mbReadingProgressUI && document.getElementById('mb-progress-root') && window.mbReadingProgress)"
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('UI 注入检测超时')), 5000))
      ]);
    } catch (e) { result.errors.push('UI 注入: ' + e.message); }

    // PDF 续读依赖的 URL 工具：#page=N 替换与 docKey 去 hash
    try {
      result.pdfHashReady = await win.webContents.executeJavaScript([
        '(function(){var m=window.mbReadingProgress;if(!m)return false;',
        'var u=m.withPageHash("file:///C:/x.pdf#page=1",7);',
        'return /#page=7$/.test(u) && m.isPdfUrl(u) &&',
        'm.normalizeDocKey(u)==="file:///C:/x.pdf";})()'
      ].join(''));
    } catch (e) { result.errors.push('PDF URL 工具: ' + e.message); }

    // 2. 滚动 → 落盘
    try {
      await guestEval(guest, '(function(){window.scrollTo(0,1200);return window.scrollY;})()');
      await sleep(1500);
      const key = pathToFileURL(DOC_HTML).href;
      const r = P.getProgress(key);
      result.saved = r.ok && r.record
        ? { mode: r.record.mode, scrollY: r.record.scrollY, ratio: r.record.ratio }
        : null;
      result.hostRecord = await win.webContents.executeJavaScript(
        '(function(){var r=window.mbReadingProgress&&window.mbReadingProgress.getRecord&&' +
        'window.mbReadingProgress.getRecord();return r?{scrollY:r.scrollY,mode:r.mode}:null;})()'
      );
    } catch (e) { result.errors.push('滚动落盘: ' + e.message); }

    // 3. 重新加载 → 自动续读
    try {
      await guestEval(guest, 'window.scrollTo(0,0)');
      // 手动归零会触发上报，先把记录写回目标位置，模拟「关掉后又打开」
      const key = pathToFileURL(DOC_HTML).href;
      P.saveProgress({
        docKey: key, title: '进度诊断文档', mode: 'scroll',
        scrollY: 1200, scrollHeight: 4000, viewportHeight: 700, ratio: 0.365
      });
      await guest.reload();
      await sleep(2200);
      result.restoredScrollY = Number(await guestEval(guest, 'window.scrollY'));
    } catch (e) { result.errors.push('续读恢复: ' + e.message); }

    // 页码型续读链路：写入 page 记录 → 触发恢复 → 检查 webview 地址带上 #page=N
    try {
      const key = pathToFileURL(DOC_HTML).href;
      P.saveProgress({
        docKey: key, title: '进度诊断文档', mode: 'page', page: 7, totalPages: 100
      });
      await win.webContents.executeJavaScript('window.mbReadingProgress.restore()');
      await sleep(900);
      result.pageRestoreUrl = await win.webContents.executeJavaScript(
        "document.getElementById('wv').getURL()"
      );
    } catch (e) { result.errors.push('页码续读: ' + e.message); }

    // 4. 清除进度
    try {
      const key = pathToFileURL(DOC_HTML).href;
      await win.webContents.executeJavaScript(
        'window.electronAPI.progressClear(' + JSON.stringify(key) + ')'
      );
      await sleep(400);
      result.cleared = !fs.existsSync(P.docFilePath(key));
    } catch (e) { result.errors.push('清除: ' + e.message); }
  } catch (e) {
    result.errors.push('主流程: ' + (e && e.stack || String(e)));
  } finally {
    result.pass =
      result.uiInjected === true &&
      result.pdfHashReady === true &&
      !!result.saved && result.saved.mode === 'scroll' && result.saved.scrollY > 800 &&
      !!result.hostRecord && result.hostRecord.scrollY > 800 &&
      result.restoredScrollY > 800 &&
      /#page=7$/.test(result.pageRestoreUrl) &&
      result.cleared === true &&
      result.errors.length === 0;
    saveResult(result);
    console.log('DIAG_PROGRESS_RESULT ' + JSON.stringify({
      pass: result.pass,
      uiInjected: result.uiInjected,
      pdfHashReady: result.pdfHashReady,
      saved: result.saved,
      hostRecord: result.hostRecord,
      restoredScrollY: result.restoredScrollY,
      pageRestoreUrl: result.pageRestoreUrl,
      cleared: result.cleared,
      errors: result.errors
    }));
    cleanupFixtures();
    try { win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
