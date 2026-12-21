'use strict';

/**
 * 智能体文档控制（control_document）+ PDF 工具栏端到端诊断（Electron）。
 *
 * 验证：
 *  1. IPC 全链路：主进程 mb-agent-doc-command → preload → agent-panel →
 *     mbAgentHost.docCommand → mb-agent-doc-command-response 回传结果；
 *  2. 跳页/翻页：goto_page / next_page / prev_page / first_page / last_page，
 *     页码越界收敛到末页；页码框与「/ N 页」总数同步；
 *  3. 缩放：zoom 150% 生效且经 webview-preload 中继推给工具栏标签；
 *  4. 查找：find 打开宿主查找栏并带入关键词，find_stop 关闭；
 *  5. 切换标签：switch_tab 按标题匹配；非 PDF 标签翻页如实报错；
 *  6. 工具栏本体：按钮点击翻页、页码框回车跳页、查找框回车触发宿主查找；
 *     工具栏不产生任何文本节点（标注锚点安全，textContent 必须为空）。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-agent-doc-command.js
 * 结果：%TEMP%/mb-doc-command-diag/result.json
 */

const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-doc-command-diag');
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
  ready: null,
  roundTrip: {},
  toolbarDom: null,
  toolbarButtons: null,
  toolbarFind: null,
  negative: null,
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
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);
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

  // 全链路往返：主进程发 mb-agent-doc-command，等面板经 docCommand 执行后回传。
  function roundTrip(args) {
    return new Promise((resolve) => {
      const token = 'diag-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
      const onResp = (_e, payload) => {
        if (!payload || payload.token !== token) return;
        ipcMain.removeListener('mb-agent-doc-command-response', onResp);
        clearTimeout(timer);
        resolve(payload.payload);
      };
      const timer = setTimeout(() => {
        ipcMain.removeListener('mb-agent-doc-command-response', onResp);
        resolve({ ok: false, error: 'diag 往返超时' });
      }, 15000);
      ipcMain.on('mb-agent-doc-command-response', onResp);
      win.webContents.send('mb-agent-doc-command', { token, args });
    });
  }

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1700);

    // 3 页 PDF fixture（与 diag-pdf-viewer 同款：printToPDF 生成）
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

    // 用真正的 createTab 建 PDF 标签（走 tabs 数组，docCommand 依赖 activeTab）
    await js(`createTab(${JSON.stringify(PDFURL.buildPdfViewUrl(pdfPath))}); true`);
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      if (!guest) continue;
      try {
        const st = await guest.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready) { result.ready = st; break; }
      } catch (_) { /* loading */ }
    }
    if (!result.ready) throw new Error('PDF 阅读器未就绪');
    await sleep(600);

    // ---- 跳页/翻页（全链路） ----
    result.roundTrip.goto = await roundTrip({ action: 'goto_page', page: 2 });
    await sleep(200);
    result.roundTrip.next = await roundTrip({ action: 'next_page' });
    await sleep(200);
    result.roundTrip.prev = await roundTrip({ action: 'prev_page' });
    result.roundTrip.first = await roundTrip({ action: 'first_page' });
    result.roundTrip.last = await roundTrip({ action: 'last_page' });
    await sleep(300);
    // 越界页码收敛到末页
    result.roundTrip.clamp = await roundTrip({ action: 'goto_page', page: 99999 });
    // 工具栏页码框/总数同步（当前在第 3 页）
    result.toolbarDom = await guest.executeJavaScript(`(() => {
      const tb = document.getElementById('mbPdfToolbar');
      const input = document.getElementById('mbTbPageInput');
      const total = tb ? tb.querySelector('.tb-total') : null;
      return {
        exists: !!tb, hidden: tb ? tb.hidden : null,
        pageInput: input ? input.value : '',
        totalLabel: total ? (total.getAttribute('data-label') || '') : '',
        textEmpty: tb ? tb.textContent === '' : null
      };
    })()`);

    // ---- 缩放（含 webview-preload 中继推标签） ----
    result.roundTrip.zoom = await roundTrip({ action: 'zoom', percent: 150 });
    await sleep(600);
    result.toolbarDom.zoomLabel = await guest.executeJavaScript(
      "document.getElementById('mbTbZoomLabel').getAttribute('data-label')"
    ).catch(() => '');
    // 标签口径：文档实际放大倍数 = 布局缩放 × 应用缩放，期望值按阅读器的布局缩放算
    result.pdfScale = await guest.executeJavaScript(
      "(() => { const tl = document.querySelector('.textLayer'); const v = tl ? parseFloat(tl.style.getPropertyValue('--scale-factor')) : NaN; return Number.isFinite(v) ? v : 0; })()"
    ).catch(() => 0);
    result.expectedZoomPct = Math.round((result.pdfScale || 1) * 150);
    // ± 按文档倍数档位步进：取当前文档倍数之上的下一档
    const PRESETS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
    result.expectedZoomPctNext = PRESETS.find((p) => p > result.expectedZoomPct + 0.5) ||
      Math.min(300, result.expectedZoomPct + 10);

    // ---- 查找（宿主查找栏） ----
    result.roundTrip.find = await roundTrip({ action: 'find', text: '价格' });
    await sleep(400);
    result.roundTrip.findUi = await js(`(() => ({
      barShown: !document.getElementById('find-bar').classList.contains('hidden'),
      input: document.getElementById('find-input').value
    }))()`);
    result.roundTrip.findStop = await roundTrip({ action: 'find_stop' });
    await sleep(200);
    result.roundTrip.findClosed = await js(
      "document.getElementById('find-bar').classList.contains('hidden')"
    );

    // ---- 滚动 ----
    result.roundTrip.scrollBottom = await roundTrip({ action: 'scroll_bottom' });
    result.roundTrip.scrollTop = await roundTrip({ action: 'scroll_top' });

    // ---- 工具栏按钮：翻页 / 缩放档位 / 查找框回车 ----
    await roundTrip({ action: 'goto_page', page: 1 });
    await sleep(200);
    result.toolbarButtons = await guest.executeJavaScript(`(async () => {
      const out = {};
      document.getElementById('mbTbNext').click();
      await new Promise((r) => setTimeout(r, 300));
      out.afterNext = window.__mbPdfViewer.getState().page;
      document.getElementById('mbTbPrev').click();
      await new Promise((r) => setTimeout(r, 300));
      out.afterPrev = window.__mbPdfViewer.getState().page;
      const input = document.getElementById('mbTbPageInput');
      input.value = '3';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      out.afterInputJump = window.__mbPdfViewer.getState().page;
      out.pageInputSynced = input.value;
      // 缩放 +：当前 150%（上一轮 zoom 设的），走宿主档位 → 175%，标签经中继回推
      document.getElementById('mbTbZoomIn').click();
      await new Promise((r) => setTimeout(r, 700));
      out.zoomLabel = document.getElementById('mbTbZoomLabel').getAttribute('data-label');
      return out;
    })()`);
    result.toolbarFind = await guest.executeJavaScript(`(async () => {
      const input = document.getElementById('mbTbFind');
      input.value = '供给';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      return { sent: true };
    })()`);
    await sleep(300);
    result.toolbarFind.barShown = await js(
      "!document.getElementById('find-bar').classList.contains('hidden')"
    );
    result.toolbarFind.input = await js("document.getElementById('find-input').value");

    // ---- 切换标签 + 非 PDF 标签负例 ----
    // data: URL 的 page-title-updated 不保证触发，改用 URL 里的 ASCII 标记匹配。
    await js(`createTab('data:text/html,<title>diag-target</title><h1>hello</h1>'); true`);
    await sleep(1200);
    result.negative = {};
    result.negative.switchAway = await roundTrip({ action: 'switch_tab', query: 'diag-target' });
    result.negative.pageOnHtml = await roundTrip({ action: 'goto_page', page: 2 });
    result.negative.switchBack = await roundTrip({ action: 'switch_tab', query: 'book' });
    result.negative.afterBack = await roundTrip({ action: 'goto_page', page: 2 });
    result.negative.switchMiss = await roundTrip({ action: 'switch_tab', query: '不存在的标签xyz' });
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    const rt = result.roundTrip;
    const lblPct = (s) => { const n = parseInt(String(s || '').replace('%', ''), 10); return Number.isFinite(n) ? n : -999; };
    const okShape = (r, page) => r && r.ok === true &&
      (page === undefined || r.page === page) &&
      (r.total === undefined || r.total === 3 || r.total === undefined);
    result.pass = !!(result.ready && result.ready.total === 3 &&
      okShape(rt.goto, 2) && okShape(rt.next, 3) && okShape(rt.prev, 2) &&
      okShape(rt.first, 1) && okShape(rt.last, 3) && okShape(rt.clamp, 3) &&
      result.toolbarDom && result.toolbarDom.exists === true &&
      result.toolbarDom.hidden === false &&
      result.toolbarDom.pageInput === '3' &&
      result.toolbarDom.totalLabel === '/ 3 页' &&
      result.toolbarDom.textEmpty === true &&
      Math.abs(lblPct(result.toolbarDom.zoomLabel) - result.expectedZoomPct) <= 1 &&
      okShape(rt.zoom) && rt.zoom.percent === 150 &&
      rt.find && rt.find.ok === true &&
      rt.findStop && rt.findStop.ok === true &&
      rt.findUi && rt.findUi.barShown === true && rt.findUi.input === '价格' &&
      rt.findClosed === true &&
      rt.scrollBottom && rt.scrollBottom.ok && rt.scrollTop && rt.scrollTop.ok &&
      result.toolbarButtons &&
      result.toolbarButtons.afterNext === 2 &&
      result.toolbarButtons.afterPrev === 1 &&
      result.toolbarButtons.afterInputJump === 3 &&
      result.toolbarButtons.pageInputSynced === '3' &&
      Math.abs(lblPct(result.toolbarButtons.zoomLabel) - result.expectedZoomPctNext) <= 1 &&
      result.toolbarFind && result.toolbarFind.barShown === true &&
      result.toolbarFind.input === '供给' &&
      result.negative && result.negative.switchAway && result.negative.switchAway.ok === true &&
      result.negative.pageOnHtml && result.negative.pageOnHtml.ok === false &&
      /不是 PDF/.test(String(result.negative.pageOnHtml.error || '')) &&
      result.negative.switchBack && result.negative.switchBack.ok === true &&
      result.negative.afterBack && result.negative.afterBack.ok === true &&
      result.negative.afterBack.page === 2 &&
      result.negative.switchMiss && result.negative.switchMiss.ok === false &&
      result.errors.length === 0);
    save();
    console.log('DIAG_DOC_COMMAND ' + JSON.stringify(result));
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  save();
  console.error(e);
  app.exit(1);
});
