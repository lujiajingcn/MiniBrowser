'use strict';

/**
 * 阅读进度与续读端到端诊断（Electron）。
 *
 * 验证四件事：
 *  1. 宿主 preload 成功注入阅读进度 UI（#mb-progress-root / window.mbReadingProgress）
 *  2. guest 滚动后经 IPC 落盘，主进程能读到 scrollY / ratio
 *  3. 进度提示条右侧关闭按钮只隐藏 UI，不清除记录，也不会被后续刷新弹回
 *  4. 重新加载文档后 guest 自动滚回上次位置（恢复链路）
 *  5. 浏览网页时不显示提示条、也不写入进度；只有本地文档才出现
 *  6. 清除进度走回收站，文件从 ReadingProgress/ 消失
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
const DOC_FILE = path.join(OUT_DIR, 'doc.txt');
const STORE_DIR = path.join(OUT_DIR, 'store');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const WEB_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><html><body style="height:5000px">网页样本，不应出现阅读进度</body></html>'
);

process.env.MB_READING_PROGRESS_DIR = STORE_DIR;

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // 用 .txt 本地文档做样本；html/htm/mhtml 属于网页，不该出现阅读进度。
  const lines = [];
  for (let i = 1; i <= 160; i++) {
    lines.push('第 ' + i + ' 段：这是用于阅读进度诊断的长文档内容，' +
      '每一段都足够长，确保文本视图出现滚动条。');
  }
  fs.writeFileSync(DOC_FILE, lines.join('\n'), 'utf8');

  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>progress diag host</title></head><body>',
    '<webview id="wv" src="' + pathToFileURL(DOC_FILE).href + '" preload="' + preloadUrl + '" ',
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
    localDocOnly: false,
    saved: null,
    hostRecord: null,
    closeButtonReady: false,
    closeHidesCard: false,
    closeKeepsProgress: false,
    hintRestored: false,
    webHidden: false,
    webNotSaved: false,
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

    // 本地文档判定：mb-view / file 文档扩展名通过；网页、SavedPages 存档不通过
    try {
      result.localDocOnly = await win.webContents.executeJavaScript([
        '(function(){var m=window.mbReadingProgress;if(!m||!m.isLocalDocumentUrl)return false;',
        'return m.isLocalDocumentUrl("mb-view://markdown/C%3A%2Fbooks%2Fnote.md") &&',
        'm.isLocalDocumentUrl("file:///C:/books/a.pdf#page=2") &&',
        'm.isLocalDocumentUrl("file:///C:/books/a.docx") &&',
        '!m.isLocalDocumentUrl("https://www.zhihu.com/question/3052") &&',
        '!m.isLocalDocumentUrl("file:///C:/app/SavedPages/zhihu.html") &&',
        '!m.isLocalDocumentUrl("file:///C:/books/page.html");})()'
      ].join(''));
    } catch (e) { result.errors.push('本地文档判定: ' + e.message); }

    // 2. 滚动 → 落盘
    try {
      await guestEval(guest, '(function(){window.scrollTo(0,1200);return window.scrollY;})()');
      await sleep(1500);
      const key = pathToFileURL(DOC_FILE).href;
      const r = P.getProgress(key);
      result.saved = r.ok && r.record
        ? { mode: r.record.mode, scrollY: r.record.scrollY, ratio: r.record.ratio }
        : null;
      result.hostRecord = await win.webContents.executeJavaScript(
        '(function(){var r=window.mbReadingProgress&&window.mbReadingProgress.getRecord&&' +
        'window.mbReadingProgress.getRecord();return r?{scrollY:r.scrollY,mode:r.mode}:null;})()'
      );

      // 3. 关闭按钮：只隐藏提示条，不清记录，也不被进度刷新弹回
      result.closeButtonReady = await win.webContents.executeJavaScript(
        "!!document.querySelector('#mb-progress-summary .close')"
      );
      result.closeHidesCard = await win.webContents.executeJavaScript([
        '(async function(){',
        'var root=document.getElementById("mb-progress-root");',
        'if(!root || root.classList.contains("hidden")) return false;',
        'document.querySelector("#mb-progress-summary .close").click();',
        'if(!root.classList.contains("hidden")) return false;',
        'await window.mbReadingProgress.refresh();',
        'return root.classList.contains("hidden") && window.mbReadingProgress.getDismissed() === true;',
        '})()'
      ].join(''));
      result.closeKeepsProgress = !!(result.saved && fs.existsSync(P.docFilePath(key)));
      result.hintRestored = await win.webContents.executeJavaScript([
        '(function(){',
        'window.mbReadingProgress.restoreHint();',
        'var root=document.getElementById("mb-progress-root");',
        'return !root.classList.contains("hidden") && window.mbReadingProgress.getDismissed() === false;',
        '})()'
      ].join(''));
    } catch (e) { result.errors.push('滚动落盘 / 关闭按钮: ' + e.message); }

    // 4. 重新加载 → 自动续读
    try {
      await guestEval(guest, 'window.scrollTo(0,0)');
      // 手动归零会触发上报，先把记录写回目标位置，模拟「关掉后又打开」
      const key = pathToFileURL(DOC_FILE).href;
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
      const key = pathToFileURL(DOC_FILE).href;
      P.saveProgress({
        docKey: key, title: '进度诊断文档', mode: 'page', page: 7, totalPages: 100
      });
      await win.webContents.executeJavaScript('window.mbReadingProgress.restore()');
      await sleep(900);
      result.pageRestoreUrl = await win.webContents.executeJavaScript(
        "document.getElementById('wv').getURL()"
      );
    } catch (e) { result.errors.push('页码续读: ' + e.message); }

    // 5. 网页样本：不显示提示条，也不生成进度记录
    try {
      await guest.loadURL(WEB_URL);
      await sleep(900);
      await guestEval(guest, 'window.scrollTo(0,900)');
      await sleep(1200);
      result.webHidden = await win.webContents.executeJavaScript(
        "document.getElementById('mb-progress-root').classList.contains('hidden')"
      );
      const wr = P.getProgress(WEB_URL);
      result.webNotSaved = !wr.ok || !wr.record;
    } catch (e) { result.errors.push('网页过滤: ' + e.message); }

    // 6. 清除进度
    try {
      const key = pathToFileURL(DOC_FILE).href;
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
      result.localDocOnly === true &&
      !!result.saved && result.saved.mode === 'scroll' && result.saved.scrollY > 800 &&
      !!result.hostRecord && result.hostRecord.scrollY > 800 &&
      result.closeButtonReady === true &&
      result.closeHidesCard === true &&
      result.closeKeepsProgress === true &&
      result.hintRestored === true &&
      result.webHidden === true &&
      result.webNotSaved === true &&
      result.restoredScrollY > 800 &&
      /#page=7$/.test(result.pageRestoreUrl) &&
      result.cleared === true &&
      result.errors.length === 0;
    saveResult(result);
    console.log('DIAG_PROGRESS_RESULT ' + JSON.stringify({
      pass: result.pass,
      uiInjected: result.uiInjected,
      pdfHashReady: result.pdfHashReady,
      localDocOnly: result.localDocOnly,
      saved: result.saved,
      hostRecord: result.hostRecord,
      closeButtonReady: result.closeButtonReady,
      closeHidesCard: result.closeHidesCard,
      closeKeepsProgress: result.closeKeepsProgress,
      hintRestored: result.hintRestored,
      webHidden: result.webHidden,
      webNotSaved: result.webNotSaved,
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
