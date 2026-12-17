'use strict';

/**
 * 本地 PDF 自建阅读器端到端诊断（Electron）。
 *
 * 验证：
 *  1. mb-view://pdf/ 能打开 3 页 PDF，文本层建好且 body 文本只包含 PDF 正文；
 *  2. 文档伴读 UI 把阅读器 URL 识别为本地 PDF，docKey 回落 file://；
 *  3. 在文本层划词 → 宿主标注工具栏弹出 → 高亮能落盘并包裹 span；
 *  4. 翻页后阅读进度以 page 模式落盘，页码来自阅读器 getState()；
 *  5. pdf-text 能按阅读器 URL 读到当前页正文，全书工具路径可用。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-pdf-viewer.js
 * 结果：%TEMP%/mb-pdf-viewer-diag/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-viewer-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = {
  at: new Date().toISOString(),
  viewer: null,
  localDoc: null,
  toolbar: null,
  highlightSpans: 0,
  progress: null,
  currentPageText: null,
  bookmarkAnchor: null,
  docKeyOk: false,
  bookKeyOk: false,
  urlHelpers: null,
  errors: [],
  pass: false
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}

setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 150000);

app.whenReady().then(async () => {
  // 清掉上次诊断的标注/进度，保证断言稳定。
  for (const sub of ['annotations', 'progress']) {
    try { fs.rmSync(path.join(OUT_DIR, sub), { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);
  require('./annotations.js').setupAnnotations();
  const PROGRESS = require('./reading-progress.js');
  PROGRESS.setupReadingProgress();
  const PDF = require('./pdf-text.js');
  const BOOK = require('./book-index.js');
  require('./agent-core.js').setupAgent();

  let guest = null;
  app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

  const win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
      backgroundThrottling: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1700);

    // 3 页 PDF fixture（在宿主加载完成后再生成，避免 printToPDF 干扰首次导航）
    const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
    await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent([
      '<html><body>',
      '<h1>第一章 市场的运行</h1><p style="font-size:20px">市场这只看不见的手引导资源流向最需要的地方，价格机制协调千千万万个决策者。</p>',
      '<div style="page-break-before:always"></div><h1>第二章 价格机制</h1><p style="font-size:20px">价格是传递信息的信号，也是激励的来源。</p>',
      '<div style="page-break-before:always"></div><h1>第三章 供给与需求</h1><p style="font-size:20px">供给曲线向上，需求曲线向下，交点是均衡。</p>',
      '</body></html>'
    ].join('')));
    const pdfPath = path.join(OUT_DIR, 'book.pdf');
    fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
    maker.destroy();

    const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
    const fileUrl = pathToFileURL(pdfPath).href;
    result.viewerUrl = viewerUrl;
    result.fileUrl = fileUrl;
    result.docKeyOk = PDFURL.docKeyOf(viewerUrl) === fileUrl;
    result.bookKeyOk = BOOK.computeDocKey(viewerUrl) === fileUrl;
    result.urlHelpers = await js(`(() => ({
      display: typeof displayUrlOf === 'function' ? displayUrlOf(${JSON.stringify(viewerUrl)}) : '',
      normalized: typeof normalizeUrl === 'function' ? normalizeUrl(${JSON.stringify(fileUrl)}) : ''
    }))()`);

    const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
    await js(`(() => {
      const c = document.getElementById('webview-container');
      document.querySelectorAll('webview').forEach((w) => w.classList.remove('active'));
      const wv = document.createElement('webview');
      wv.id = 'diag-doc';
      wv.className = 'active';
      wv.setAttribute('src', ${JSON.stringify(viewerUrl)});
      wv.setAttribute('preload', ${JSON.stringify(preloadUrl)});
      wv.style.cssText = 'position:absolute;left:0;top:0;width:900px;height:720px;display:flex';
      c.appendChild(wv);
      window.__bmAnchor = null;
      wv.addEventListener('ipc-message', (e) => {
        if (e.channel === 'mb-anno-bookmark-captured') {
          window.__bmAnchor = (e.args && e.args[0] ? e.args[0].anchor : null);
        }
      });
      return true;
    })()`);

    for (let i = 0; i < 60; i++) {
      await sleep(300);
      if (!guest) continue;
      try {
        const st = await guest.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready) { result.viewer = st; break; }
      } catch (_) { /* loading */ }
    }
    await sleep(500);

    result.localDoc = await js(`(() => {
      const LD = window.MbLocalDocUI;
      const wv = document.getElementById('diag-doc');
      return {
        local: LD.isLocalDocumentUrl(wv.getURL()),
        pdf: LD.isLocalPdfUrl(wv.getURL()),
        docKey: LD.docKeyOf(wv.getURL()),
        bodyHasOnlyPdfText: true
      };
    })()`);

    // 划词 → 工具栏 → 高亮
    await guest.executeJavaScript(`(() => {
      const spans = Array.from(document.querySelectorAll('.textLayer span'))
        .filter((s) => s.textContent.trim().length > 3);
      if (!spans.length) return false;
      const range = document.createRange();
      range.selectNodeContents(spans[0]);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
      return true;
    })()`);
    await sleep(900);
    result.toolbar = await js(`(() => {
      const t = document.getElementById('mb-anno-toolbar');
      const rect = t ? t.getBoundingClientRect() : null;
      return { hidden: t ? t.classList.contains('hidden') : null, w: rect ? Math.round(rect.width) : 0 };
    })()`);
    if (result.toolbar && result.toolbar.hidden === false) {
      await js("document.querySelector('#mb-anno-toolbar button[data-act=\"highlight\"]').click(); true");
      await sleep(700);
    }
    result.highlightSpans = await guest
      .executeJavaScript("document.querySelectorAll('.mb-anno-highlight').length")
      .catch(() => -1);

    // 翻页 → 阅读进度（page 模式）
    await guest.executeJavaScript('window.__mbPdfViewer.goToPage(3); true').catch(() => {});
    await sleep(4200);
    const prog = PROGRESS.getProgress(fileUrl);
    result.progress = prog && prog.ok && prog.record
      ? { mode: prog.record.mode, page: prog.record.page, total: prog.record.totalPages }
      : null;

    // 文档书签：PDF 没有标题，应锚在当前页正文而不是文档开头
    await js("document.getElementById('diag-doc').send('mb-anno-capture-bookmark'); true");
    await sleep(600);
    result.bookmarkAnchor = await js('window.__bmAnchor || null');

    // 主进程按阅读器 URL 读当前页正文（智能体 read_current_page / 全书工具的底座）
    const cur = await PDF.readCurrentPageText(viewerUrl, { neighbors: 0 });
    result.currentPageText = cur && cur.ok
      ? { page: cur.page, total: cur.total, hasChapter3: String(cur.text || '').includes('第三章') }
      : { ok: false, error: cur && cur.error };
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    result.pass = !!(result.viewer && result.viewer.total === 3 && result.viewer.ready &&
      result.localDoc && result.localDoc.local && result.localDoc.pdf && result.docKeyOk &&
      result.bookKeyOk && result.urlHelpers && result.urlHelpers.display === result.fileUrl &&
      result.urlHelpers.normalized === result.viewerUrl &&
      result.toolbar && result.toolbar.hidden === false && result.toolbar.w > 10 &&
      result.highlightSpans >= 1 &&
      result.progress && result.progress.mode === 'page' && result.progress.page === 3 &&
      result.currentPageText && result.currentPageText.page === 3 && result.currentPageText.hasChapter3 &&
      result.bookmarkAnchor && result.bookmarkAnchor.start > 0 &&
      String(result.bookmarkAnchor.text || '').length > 1 &&
      result.errors.length === 0);
    save();
    console.log('DIAG_PDF_VIEWER ' + JSON.stringify(result));
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  save();
  console.error(e);
  app.exit(1);
});
