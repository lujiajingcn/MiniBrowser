'use strict';

/**
 * 本地 PDF 缩放百分比语义诊断（Electron）。
 *
 * 问题：打开本地 PDF 时，PDF 工具栏上的百分比，是不是「用户看到的实际放大倍数」。
 *
 * 已知的缩放模型（vendor/pdfjs/viewer/pdf-viewer.js）：
 *   ① 布局缩放 scale：打开时 fitScale() = clamp((clientWidth - 36) / nativeWidth, 0.6, 2.4)，
 *      之后固定不变（为保文本层字符偏移稳定），页面按 nativeWidth × scale 渲染成 CSS px；
 *   ② 宿主缩放 Z = 1.2 ^ zoomLevel：webview.setZoomLevel()，应用级缩放。
 *   屏幕上的实际放大倍数 = scale × Z。
 *   而工具栏标签 #mbTbZoomLabel 显示的只是 ②（宿主缩放百分比）。
 *
 * 本脚本量出每档状态下：标签值、布局缩放 scale、宿主缩放 Z、实际放大倍数，
 * 并用「页面在屏幕上是否撑满阅读区」做交叉验证。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-pdf-zoom.js
 * 结果：%TEMP%/mb-pdf-zoom-diag/result.json
 */
const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-zoom-diag');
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
  fixture: null,
  samples: [],
  fitWidthCmd: null,
  verdict: '',
  errors: [],
  pass: false
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}

/** 宿主侧解析 PDF，取原生页宽（scale=1 时的 CSS px）。失败返回 { error }。 */
function nativePageSize(pdfPath) {
  try {
    const lib = require('./vendor/pdfjs/pdf.js');
    if (lib.GlobalWorkerOptions) {
      lib.GlobalWorkerOptions.workerSrc = path.join(ROOT, 'vendor', 'pdfjs', 'pdf.worker.js');
    }
    const data = new Uint8Array(fs.readFileSync(pdfPath));
    return lib.getDocument({
      data: data,
      isEvalSupported: false,
      useSystemFonts: true,
      verbosity: 0
    }).promise.then(async (doc) => {
      const page = await doc.getPage(1);
      const vp = page.getViewport({ scale: 1 });
      const out = { width: vp.width, height: vp.height, pages: doc.numPages };
      try { await doc.destroy(); } catch (_) { /* ignore */ }
      return out;
    }).catch((e) => ({ error: String((e && e.message) || e) }));
  } catch (e) {
    return Promise.resolve({ error: String((e && e.message) || e) });
  }
}

/** 读 guest 里的缩放状态：标签 / 页面宽 / 布局缩放 / 布局视口宽 / dpr。 */
async function measureGuest(guest) {
  const code = [
    '(() => {',
    '  const out = {};',
    '  const lbl = document.getElementById("mbTbZoomLabel");',
    '  out.label = lbl ? (lbl.getAttribute("data-label") || "") : "";',
    '  const page = document.querySelector(".page");',
    '  out.pageCssWidth = page ? page.offsetWidth : 0;',
    '  const tl = document.querySelector(".textLayer");',
    '  const sf = tl ? parseFloat(tl.style.getPropertyValue("--scale-factor")) : NaN;',
    '  out.scaleFactor = Number.isFinite(sf) ? sf : 0;',
    '  out.clientWidth = document.documentElement.clientWidth;',
    '  out.innerWidth = window.innerWidth;',
    '  out.vvWidth = window.visualViewport ? window.visualViewport.width : 0;',
    '  out.vvScale = window.visualViewport ? window.visualViewport.scale : 0;',
    '  out.dpr = window.devicePixelRatio;',
    '  return JSON.stringify(out);',
    '})()'
  ].join('\n');
  const raw = await guest.executeJavaScript(code);
  return JSON.parse(raw || '{}');
}

/** 读宿主页面状态：宿主 dpr、webview 在宿主里的尺寸。 */
async function measureHost(win) {
  const code = [
    '(() => {',
    '  const wv = document.getElementById("diag-doc");',
    '  const r = wv ? wv.getBoundingClientRect() : null;',
    '  return JSON.stringify({',
    '    dpr: window.devicePixelRatio,',
    '    wvW: r ? Math.round(r.width) : 0,',
    '    wvH: r ? Math.round(r.height) : 0',
    '  });',
    '})()'
  ].join('\n');
  const raw = await win.webContents.executeJavaScript(code);
  return JSON.parse(raw || '{}');
}

/**
 * 屏幕实测：抓 webview 区域截图，扫出 PDF 白色页面在屏幕上的像素宽度。
 * 这是「用户到底看到多大」的直接证据，不依赖任何换算假设。
 */
async function screenPageWidth(win) {
  const rectCode = [
    '(() => {',
    '  const el = document.getElementById("diag-doc");',
    '  if (!el) return JSON.stringify(null);',
    '  const r = el.getBoundingClientRect();',
    '  return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });',
    '})()'
  ].join('\n');
  const rect = JSON.parse((await win.webContents.executeJavaScript(rectCode)) || 'null');
  if (!rect) return { error: 'no webview rect' };
  const img = await win.webContents.capturePage(rect);
  const b64 = img.toPNG().toString('base64');
  const code = [
    '(async () => {',
    '  const im = new Image();',
    '  im.src = "data:image/png;base64,' + b64 + '";',
    '  await im.decode();',
    '  const c = document.createElement("canvas");',
    '  c.width = im.width; c.height = im.height;',
    '  const ctx = c.getContext("2d");',
    '  ctx.drawImage(im, 0, 0);',
    '  const d = ctx.getImageData(0, 0, im.width, im.height).data;',
    '  let best = 0;',
    '  for (const fy of [0.35, 0.5, 0.65]) {',
    '    const row = Math.floor(im.height * fy);',
    '    let start = -1;',
    '    for (let x = 0; x < im.width; x++) {',
    '      const i = (row * im.width + x) * 4;',
    '      const w = d[i] > 232 && d[i+1] > 232 && d[i+2] > 232;',
    '      if (w && start < 0) start = x;',
    '      if (!w && start >= 0) { if (x - start > best) best = x - start; start = -1; }',
    '    }',
    '  }',
    '  return JSON.stringify({ shotW: im.width, shotH: im.height, pageWhiteW: best });',
    '})()'
  ].join('\n');
  const raw = await win.webContents.executeJavaScript(code);
  return JSON.parse(raw || '{}');
}
/**
 * 采一档状态。
 * level = 宿主 zoom level（0 = 100%），hostZoom = 1.2^level。
 */
async function sample(guest, win, label, level, native) {
  const g = await measureGuest(guest);
  const h = await measureHost(win);
  const hostZoom = Math.pow(1.2, level || 0);

  // 布局缩放：优先读阅读器写在文本层上的 --scale-factor；否则用 页面宽/原生宽 反推。
  let layoutScale = g.scaleFactor;
  let scaleSource = 'textLayer --scale-factor';
  if (!(layoutScale > 0) && native && native.width > 0 && g.pageCssWidth > 0) {
    layoutScale = g.pageCssWidth / native.width;
    scaleSource = 'pageCssWidth / nativeWidth';
  }

  // dpr 交叉验证：宿主 px = guest px × (guestDpr ÷ hostDpr)，故该比值应等于宿主缩放倍率。
  const dprRatio = h.dpr ? (g.dpr || 0) / h.dpr : 0;

  const shown = parseInt(String(g.label).replace('%', ''), 10);
  const effectivePct = layoutScale * hostZoom * 100;

  const row = {
    label: label,
    shownPct: Number.isFinite(shown) ? shown : null,
    hostZoomFactor: Math.round(hostZoom * 1000) / 1000,
    layoutScale: Math.round(layoutScale * 10000) / 10000,
    scaleSource: scaleSource,
    effectivePct: Math.round(effectivePct * 10) / 10,
    diffPct: Math.round((effectivePct - (Number.isFinite(shown) ? shown : 0)) * 10) / 10,
    guestDpr: g.dpr,
    hostDpr: h.dpr,
    dprRatio: Math.round(dprRatio * 1000) / 1000,
    pageCssWidth: g.pageCssWidth,
    clientWidth: g.clientWidth,
    pageOnScreenWidth: Math.round(g.pageCssWidth * hostZoom),
    viewportOnScreenWidth: Math.round((g.clientWidth || 0) * hostZoom),
    nativeWidth: native ? (native.width || 0) : 0,
    nativeError: native ? (native.error || '') : ''
  };
  result.samples.push(row);
  console.log('  ' + label +
    '：标签=' + g.label +
    ' 布局缩放=' + row.layoutScale + '(' + scaleSource + ')' +
    ' 宿主缩放=' + row.hostZoomFactor +
    ' 实际放大=' + row.effectivePct + '%' +
    ' 差=' + row.diffPct + 'pt' +
    ' | 页面在屏幕上=' + row.pageOnScreenWidth + 'px 阅读区=' + row.viewportOnScreenWidth + 'px' +
    ' dpr比=' + row.dprRatio);
  return row;
}

setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 150000);

app.whenReady().then(async () => {
  let guest = null;
  app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

  const win = new BrowserWindow({
    width: Number(process.env.MB_DIAG_WIN_W || 1200),
    height: 850,
    show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    cp.registerHandler(protocol);
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1700);

    // ---- PDF fixture ----
    const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
    await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent([
      '<html><body>',
      '<h1>第一章 市场的运行</h1><p style="font-size:20px">市场这只看不见的手引导资源流向最需要的地方，价格机制协调千千万万个决策者。</p>',
      '<div style="page-break-before:always"></div><h1>第二章 价格机制</h1><p style="font-size:20px">价格是传递信息的信号，也是激励的来源。</p>',
      '</body></html>'
    ].join('')));
    const pdfPath = path.join(OUT_DIR, 'book.pdf');
    fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
    maker.destroy();

    const native = await nativePageSize(pdfPath);
    result.fixture = { path: pdfPath, native: native };
    console.log('[diag] PDF 原生页宽(scale=1)：' + (native.width || ('取不到：' + native.error)));

    // ---- 打开 PDF ----
    const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
    const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
    const openCode = [
      '(() => {',
      '  const c = document.getElementById("webview-container");',
      '  const wv = document.createElement("webview");',
      '  wv.id = "diag-doc";',
      '  wv.className = "active";',
      '  wv.setAttribute("src", ' + JSON.stringify(viewerUrl) + ');',
      '  wv.setAttribute("preload", ' + JSON.stringify(preloadUrl) + ');',
      '  wv.style.cssText = "position:absolute;left:0;top:0;width:' + (process.env.MB_DIAG_WV_W || 900) + 'px;height:720px;display:flex";',
      '  c.appendChild(wv);',
      '  return true;',
      '})()'
    ].join('\n');
    await js(openCode);

    for (let i = 0; i < 60; i++) {
      await sleep(300);
      if (!guest) continue;
      try {
        const st = await guest.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready) break;
      } catch (_) { /* loading */ }
    }
    await sleep(800);

    // 文本层是懒渲染的，等 --scale-factor 落上
    for (let i = 0; i < 30; i++) {
      const m = await measureGuest(guest);
      if (m.scaleFactor > 0) break;
      await sleep(300);
    }

    // ① 刚打开（宿主缩放 100%）
    await sample(guest, win, '刚打开(宿主100%)', 0, native);

    // ② 宿主缩放：分别试 WebContents.setZoomLevel 与 webview DOM 的 setZoomLevel，
    //    确认缩放到底作用在哪一层（会不会改变 guest 的布局视口）。
    const level = Math.log(2) / Math.log(1.2);
    const before = await measureGuest(guest);
    guest.setZoomLevel(level);
    await sleep(900);
    const afterWc = await measureGuest(guest);
    const wcInfo = { zoomFactor: guest.getZoomFactor(), zoomLevel: guest.getZoomLevel() };
    await js('document.getElementById("diag-doc").setZoomLevel(' + level.toFixed(6) + ')');
    await sleep(900);
    const afterDom = await measureGuest(guest);
    const domInfo = { zoomFactor: guest.getZoomFactor(), zoomLevel: guest.getZoomLevel() };
    result.zoomApply = {
      before: before, afterWc: afterWc, wcInfo: wcInfo, afterDom: afterDom, domInfo: domInfo
    };
    console.log('  缩放生效检查：');
    const brief = (m) => 'clientWidth=' + m.clientWidth + ' innerWidth=' + m.innerWidth + ' vvWidth=' + m.vvWidth + ' vvScale=' + m.vvScale + ' dpr=' + m.dpr;
    console.log('    基线              ' + brief(before));
    console.log('    WebContents 缩放  ' + brief(afterWc) + ' factor=' + wcInfo.zoomFactor + ' level=' + wcInfo.zoomLevel);
    console.log('    webview DOM 缩放  ' + brief(afterDom) + ' factor=' + domInfo.zoomFactor + ' level=' + domInfo.zoomLevel);
    // 标签按宿主做法推送
    guest.send('mb-pdf-zoom-push', { percent: Math.round(Math.pow(1.2, level) * 100) });
    await sleep(600);
    await sample(guest, win, '宿主缩放200%', level, native);

    // ③ 屏幕实测：100% 与 200% 下，PDF 白色页面在屏幕上的像素宽度
    // 隐藏窗口不产生新帧，截图会是陈旧帧——先置为非激活显示，让它真正出帧。
    win.showInactive();
    await sleep(1500);
    guest.setZoomLevel(0);
    await sleep(1500);
    const shot100 = await screenPageWidth(win);
    guest.setZoomLevel(level);
    await sleep(1500);
    const shot200 = await screenPageWidth(win);
    result.screenShot = { at100: shot100, at200: shot200 };
    console.log('  屏幕实测：100% 时白页宽=' + shot100.pageWhiteW + 'px（截图 ' + shot100.shotW + 'x' + shot100.shotH + '）' +
      ' 200% 时白页宽=' + shot200.pageWhiteW + 'px（截图 ' + shot200.shotW + 'x' + shot200.shotH + '）');

    // ④ 点「适应宽度」：阅读器算出该用的百分比并派发 zoom 命令
    const fitCode = [
      '(async () => {',
      '  let captured = null;',
      '  const h = (e) => { if (e.detail && e.detail.args) captured = e.detail.args; };',
      '  window.addEventListener("mb-pdf-toolbar-cmd", h);',
      '  const btn = document.getElementById("mbTbFitWidth");',
      '  if (btn) btn.click();',
      '  await new Promise((r) => setTimeout(r, 500));',
      '  window.removeEventListener("mb-pdf-toolbar-cmd", h);',
      '  return JSON.stringify(captured);',
      '})()'
    ].join('\n');
    const fitCmd = await guest.executeJavaScript(fitCode);
    result.fitWidthCmd = JSON.parse(fitCmd || 'null');
    console.log('  「适应宽度」派发的命令：' + fitCmd);
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    const rows = result.samples.filter((s) => s.layoutScale > 0);
    if (rows.length) {
      const maxDiff = Math.max.apply(null, rows.map((r) => Math.abs(r.diffPct)));
      result.verdict = maxDiff <= 2
        ? '标签百分比与实际放大倍数一致（误差 ≤2pt）'
        : '标签百分比 ≠ 实际放大倍数：标签只反映宿主缩放，实际放大还要乘布局缩放 scale（最大差 ' + maxDiff + 'pt）';
      console.log('\n结论：' + result.verdict);
    } else {
      result.verdict = '未取到布局缩放，无法判定';
      console.log('\n结论：' + result.verdict);
    }
    result.pass = !result.errors.length && result.samples.length > 0;
    save();
    console.log('详情：' + RESULT_FILE);
    app.exit(process.exitCode || 0);
  }
});
