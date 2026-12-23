'use strict';

/**
 * 自建 PDF 阅读器「大文档续读」回归诊断（Electron，真实 index.html）。
 *
 * 背景：自建 PDF 阅读器的 window.__mbPdfViewer.ready 要等**全部页文本层**
 * 建完才为真（大书需要数分钟）。旧续读逻辑等 v.ready 才调用 goToPage，
 * 6 秒超时后放弃；随后 3 秒轮询又看到第 1 页，把历史进度覆盖成第 1 页，
 * 表现为「重启后总是回到第 1 页」。
 *
 * 验证：
 *  1. 打开 4 页 PDF → 进入第 3 页并写入进度记录；
 *  2. 模拟大书文本层未建完（ready=false）、当前停在第 1 页；
 *  3. 触发续读（等价于重启打开）：必须跳到第 3 页，且轮询不能把记录覆盖成第 1 页。
 *
 * 运行：electron --no-sandbox diag-pdf-progress-restore.js
 */
const { app, BrowserWindow, ipcMain, protocol, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-progress-restore-diag');
const STORE_DIR = path.join(OUT_DIR, 'progress');
const PDF_FILE = path.join(OUT_DIR, 'large-book.pdf');

process.env.MB_READING_PROGRESS_DIR = STORE_DIR;
process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
app.setPath('userData', path.join(OUT_DIR, 'userdata-' + process.pid));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.on('window-all-closed', () => { /* keep alive until finally */ });

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

/** 构造 4 页带文字的合法 PDF（Helvetica Type1，足够 pdf.js 建文本层）。 */
function makePdf() {
  const pages = 4;
  const pageIds = [];
  const contentIds = [];
  let nextId = 3;
  for (let i = 0; i < pages; i++) { pageIds.push(nextId++); contentIds.push(nextId++); }
  const fontId = nextId++;
  const objs = {};
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [' + pageIds.map((id) => id + ' 0 R').join(' ') +
    '] /Count ' + pages + ' >>';
  for (let i = 0; i < pages; i++) {
    objs[pageIds[i]] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 ' + fontId + ' 0 R >> >> /Contents ' + contentIds[i] + ' 0 R >>';
    const text = 'BT /F1 24 Tf 72 700 Td (Chapter ' + (i + 1) + ' content line for reading) Tj ET';
    objs[contentIds[i]] = '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream';
  }
  objs[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const totalObjects = fontId;
  let buf = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n <= totalObjects; n++) {
    offsets[n] = buf.length;
    buf += n + ' 0 obj\n' + objs[n] + '\nendobj\n';
  }
  const xrefPos = buf.length;
  buf += 'xref\n0 ' + (totalObjects + 1) + '\n0000000000 65535 f \n';
  for (let n = 1; n <= totalObjects; n++) {
    buf += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  }
  buf += 'trailer\n<< /Size ' + (totalObjects + 1) + ' /Root 1 0 R >>\nstartxref\n' +
    xrefPos + '\n%%EOF\n';
  return Buffer.from(buf, 'latin1');
}

function setupIpc() {
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-anno-list-all': async () => ({ ok: true, items: [] }),
    'mb-agent-sessions-list': async () => ({ ok: true, sessions: [] }),
    'mb-book-index-status': async () => ({ ok: true, status: 'ready' }),
    'mb-book-summary-status': async () => ({ ok: true, status: 'ready' }),
    'mb-settings-get': async () => ({ ok: true }),
    'mb-dict-lookup': async (_e, word) => ({ ok: true, found: false, word, entries: [] })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

async function waitFor(fn, tries, intervalMs) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs || 150);
  }
  return null;
}

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  let win = null;
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    try { fs.rmSync(STORE_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    fs.writeFileSync(PDF_FILE, makePdf());
    cp.registerHandler(protocol);
    const P = require('./reading-progress');
    P.setupReadingProgress();
    setupIpc();

    const viewerUrl = PDFURL.buildPdfViewUrl(PDF_FILE);
    const docKey = pathToFileURL(PDF_FILE).href;

    win = new BrowserWindow({
      width: 1150,
      height: 820,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, 'preload.js'),
        webviewTag: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1600);

    const created = await win.webContents.executeJavaScript(`
      (function(){
        if (typeof createTab !== 'function') return { ok: false, reason: 'createTab unavailable' };
        createTab(${JSON.stringify(viewerUrl)});
        return { ok: true };
      })()
    `);
    exp(created.ok, '应能创建 PDF 标签');

    const guest = await waitFor(() => {
      const list = webContents.getAllWebContents().filter((wc) => {
        if (wc.isDestroyed() || wc.getType() !== 'webview') return false;
        try { return /^mb-view:\/\/pdf\//i.test(String(wc.getURL() || '')); } catch (_) { return false; }
      });
      return list.length ? list[list.length - 1] : null;
    }, 80, 100);
    exp(!!guest, '应找到 PDF 阅读器 guest');
    if (guest) {
      const ready = await waitFor(async () => {
        try {
          const st = await guest.executeJavaScript(
            'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
          );
          return st && st.total === 4 ? st : null;
        } catch (_) { return null; }
      }, 80, 150);
      log.push(['PDF 阅读器就绪', JSON.stringify(ready)]);
      exp(!!ready, 'PDF 阅读器应加载出 4 页');

      // 进入第 3 页并保存进度记录（模拟上次阅读位置）
      await guest.executeJavaScript('window.__mbPdfViewer.goToPage(3); true');
      await sleep(400);
      const saved = P.saveProgress({
        docKey, title: 'large-book.pdf', mode: 'page', page: 3, totalPages: 4
      });
      log.push(['预置进度', JSON.stringify(saved.record && { page: saved.record.page, total: saved.record.totalPages })]);
      // 让宿主 UI 读到这条预置进度（真实启动时进度在页面加载前就已存在）
      await win.webContents.executeJavaScript('window.mbReadingProgress.refresh(); true');
      await sleep(300);

      // 模拟大书：文本层仍未建完（ready=false），同时把阅读器退回第 1 页
      // （注意：先 done 让页面不会马上被轮询写回，随后立刻触发恢复）
      await guest.executeJavaScript(`
        (function(){
          // 锁死 ready=false，确定性地模拟「大书文本层尚未建完」
          Object.defineProperty(window.__mbPdfViewer, 'ready', {
            get: function(){ return false; },
            set: function(){},
            configurable: true
          });
          window.__mbPdfViewer.goToPage(1);
          return window.__mbPdfViewer.getState();
        })()
      `);
      await win.webContents.executeJavaScript('window.mbReadingProgress.restore(); true');
      // 等待超过轮询周期（3s），验证恢复成功且轮询没有把历史进度覆盖成第 1 页
      await sleep(4200);
      const st = await guest.executeJavaScript('window.__mbPdfViewer.getState()');
      const rec = P.getProgress(docKey);
      log.push(['ready=false 续读后页面', JSON.stringify({ page: st && st.page, ready: st && st.ready })]);
      log.push(['轮询后落盘记录', JSON.stringify(rec.record && { page: rec.record.page })]);
      exp(st && st.page === 3,
        '即使 ready=false 也应续读到第 3 页，实际 ' + JSON.stringify(st && st.page));
      exp(rec.record && rec.record.page === 3,
        '轮询不应把历史进度覆盖成第 1 页，实际 ' + JSON.stringify(rec.record && rec.record.page));
    }
  } catch (e) {
    fails.push((e && e.stack) || String(e));
  } finally {
    console.log('\n======== PDF 大文档续读 验证 ========');
    log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(24, ' ') + v));
    console.log('=====================================');
    if (fails.length) {
      console.error('\n失败 ' + fails.length + ' 项：');
      fails.forEach((f) => console.error('  X ' + f));
      process.exitCode = 1;
    } else {
      console.log('\n全部通过：文本层未建完时也能续读到目标页，且不会被轮询覆盖回第 1 页。');
    }
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
