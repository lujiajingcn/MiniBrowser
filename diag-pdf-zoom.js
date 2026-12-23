'use strict';

/**
 * 本地 PDF 缩放百分比诊断（Electron）。
 *
 * 口径：PDF 工具栏标签显示的是**文档实际放大倍数** = 布局缩放 scale × 应用缩放 Z。
 *   ① 布局缩放 scale：打开时 fitScale() = clamp((clientWidth - 36) / nativeWidth, 0.6, 2.4)，
 *      之后固定不变（为保文本层字符偏移稳定），页面按 nativeWidth × scale 渲染成 CSS px；
 *   ② 应用缩放 Z = 1.2 ^ zoomLevel：webview.setZoomLevel()，整帧放大、**不重排**
 *      （实测 guest 的布局视口宽与 devicePixelRatio 都不随缩放变）。
 *
 * 本脚本量四件事：
 *   1. 标签值是否等于文档实际放大倍数（scale × Z）；
 *   2. ± 按钮是否按标签口径（文档倍数）步进；
 *   3. 「适应宽度」派发的命令；
 *   4. 屏幕实测：缩放前后 PDF 白页的像素宽度，应当正好是 Z 倍。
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
const TB_ZOOM_PRESETS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
const result = {
  at: new Date().toISOString(),
  fixture: null,
  samples: [],
  plusStep: null,
  fitWidthCmd: null,
  screenShot: null,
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

/** 屏幕实测：抓 webview 区域截图，扫出 PDF 白色页面在屏幕上的像素宽度。 */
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

function labelPct(label) {
  const n = parseInt(String(label || '').replace('%', ''), 10);
  return Number.isFinite(n) ? n : null;
}

/** 采一档状态：标签值应当等于 布局缩放 × 应用缩放。 */
async function sample(guest, win, label, level, native) {
  const g = await measureGuest(guest);
  const h = await measureHost(win);
  const hostZoom = Math.pow(1.2, level || 0);

  let layoutScale = g.scaleFactor;
  let scaleSource = 'textLayer --scale-factor';
  if (!(layoutScale > 0) && native && native.width > 0 && g.pageCssWidth > 0) {
    layoutScale = g.pageCssWidth / native.width;
    scaleSource = 'pageCssWidth / nativeWidth';
  }

  const shown = labelPct(g.label);
  const expected = Math.round(layoutScale * hostZoom * 100);
  const row = {
    label: label,
    shownPct: shown,
    expectedDocPct: expected,
    labelOk: shown !== null && Math.abs(shown - expected) <= 1,
    hostZoomFactor: Math.round(hostZoom * 1000) / 1000,
    layoutScale: Math.round(layoutScale * 10000) / 10000,
    scaleSource: scaleSource,
    guestDpr: g.dpr,
    hostDpr: h.dpr,
    clientWidth: g.clientWidth,
    innerWidth: g.innerWidth,
    vvScale: g.vvScale,
    pageCssWidth: g.pageCssWidth,
    nativeWidth: native ? (native.width || 0) : 0,
    nativeError: native ? (native.error || '') : ''
  };
  result.samples.push(row);
  console.log('  ' + label +
    '：标签=' + g.label +
    ' 期望(布局' + row.layoutScale + '×应用' + row.hostZoomFactor + ')=' + expected + '%' +
    (row.labelOk ? ' ✓' : ' ✗'));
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

    // ① 刚打开（应用缩放 100%）——标签应显示文档实际放大倍数
    const s100 = await sample(guest, win, '刚打开(应用100%)', 0, native);
    const layoutScale = s100.layoutScale;

    // ② 应用缩放放大到 200%（宿主做法：setZoomLevel + 把百分比推给阅读器标签）
    const level = Math.log(2) / Math.log(1.2);
    guest.setZoomLevel(level);
    guest.send('mb-pdf-zoom-push', { percent: Math.round(Math.pow(1.2, level) * 100) });
    await sleep(1000);
    await sample(guest, win, '应用缩放200%', level, native);

    // ③ ± 按钮：应按文档倍数档位步进，派发的命令换算回应用缩放
    const grabCmd = (btnId) => [
      '(async () => {',
      '  let captured = null;',
      '  const h = (e) => { if (e.detail && e.detail.args) captured = e.detail.args; };',
      '  window.addEventListener("mb-pdf-toolbar-cmd", h);',
      '  const btn = document.getElementById("' + btnId + '");',
      '  if (btn) btn.click();',
      '  await new Promise((r) => setTimeout(r, 400));',
      '  window.removeEventListener("mb-pdf-toolbar-cmd", h);',
      '  return JSON.stringify(captured);',
      '})()'
    ].join('\n');
    const beforePlus = await measureGuest(guest);
    const curDoc = labelPct(beforePlus.label);
    const plusCmd = JSON.parse((await guest.executeJavaScript(grabCmd('mbTbZoomIn'))) || 'null');
    let expectNextDoc = null;
    for (const p of TB_ZOOM_PRESETS) { if (p > curDoc + 0.5) { expectNextDoc = p; break; } }
    if (expectNextDoc == null) expectNextDoc = Math.min(300, curDoc + 10);
    // 宿主做法：应用命令里的应用缩放，并把百分比回推给阅读器
    if (plusCmd && plusCmd.action === 'zoom') {
      guest.setZoomLevel(Math.log((plusCmd.percent / 100)) / Math.log(1.2));
      guest.send('mb-pdf-zoom-push', { percent: plusCmd.percent });
      await sleep(900);
    }
    const afterPlus = await measureGuest(guest);
    const shownAfterPlus = labelPct(afterPlus.label);
    result.plusStep = {
      labelBefore: beforePlus.label,
      cmd: plusCmd,
      expectNextDocPct: expectNextDoc,
      labelAfter: afterPlus.label,
      labelAfterPct: shownAfterPlus,
      ok: !!plusCmd && plusCmd.action === 'zoom' &&
        shownAfterPlus !== null && Math.abs(shownAfterPlus - expectNextDoc) <= 1
    };
    console.log('  ± 按钮：' + beforePlus.label + ' → 派发 ' + JSON.stringify(plusCmd) +
      ' → 标签 ' + afterPlus.label + '（期望 ' + expectNextDoc + '%）' +
      (result.plusStep.ok ? ' ✓' : ' ✗'));

    // ④ 「适应宽度」：应按当前阅读区宽度算出铺满所需的应用缩放，而不是固定 100%
    const beforeFit = await measureGuest(guest);
    const appPct = Number(plusCmd && plusCmd.percent) || 100;
    const expectFit = Math.max(30, Math.min(300,
      Math.floor(appPct * (beforeFit.clientWidth || 900) / (beforeFit.pageCssWidth || 1) * 100) / 100));
    const fitCmd = JSON.parse((await guest.executeJavaScript(grabCmd('mbTbFitWidth'))) || 'null');
    result.fitWidthCmd = fitCmd;
    result.fitExpect = {
      appPct: appPct,
      clientWidth: beforeFit.clientWidth,
      pageCssWidth: beforeFit.pageCssWidth,
      percent: expectFit
    };
    console.log('  「适应宽度」派发的命令：' + JSON.stringify(fitCmd) +
      '（期望 ' + expectFit + '% = 应用' + appPct + '% × 视口' + beforeFit.clientWidth +
      ' / 页宽' + beforeFit.pageCssWidth + '）');
    // 本诊断只截获 fit 命令，并未真的让宿主执行并把结果推回阅读器。
    // 显式推送一个非适配目标（当前应用缩放）退出保持态，避免它的轮询在
    // 下面的独立 setZoomLevel 屏幕实测期间继续改布局。
    guest.send('mb-pdf-zoom-push', { percent: appPct });
    await sleep(150);

    // ⑤ 屏幕实测：100% 与 200% 下，PDF 白色页面在屏幕上的像素宽度
    win.showInactive();
    await sleep(1500);
    guest.setZoomLevel(0);
    await sleep(1500);
    const shot100 = await screenPageWidth(win);
    guest.setZoomLevel(level);
    await sleep(1500);
    const shot200 = await screenPageWidth(win);
    result.screenShot = { at100: shot100, at200: shot200, ratio: Math.round((shot200.pageWhiteW / (shot100.pageWhiteW || 1)) * 100) / 100 };
    console.log('  屏幕实测：100% 时白页宽=' + shot100.pageWhiteW + 'px，200% 时白页宽=' + shot200.pageWhiteW +
      'px（比值 ' + result.screenShot.ratio + '，期望 2）');
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    const rows = result.samples.filter((s) => s.layoutScale > 0);
    const allOk = rows.length > 0 && rows.every((r) => r.labelOk);
    const parts = [];
    parts.push(allOk ? '标签 = 文档实际放大倍数 ✓' : '标签与文档实际放大倍数不一致 ✗');
    if (result.plusStep) parts.push(result.plusStep.ok ? '± 按文档倍数步进 ✓' : '± 步进异常 ✗');
    if (result.fitWidthCmd) {
      parts.push(result.fitWidthCmd.action === 'zoom' && result.fitExpect &&
        Math.abs(Number(result.fitWidthCmd.percent) - result.fitExpect.percent) < 0.011
        ? '「适应宽度」按当前宽度算出 ' + result.fitExpect.percent + '% ✓'
        : '「适应宽度」派发异常 ✗');
    }
    if (result.screenShot && result.screenShot.ratio) {
      parts.push(Math.abs(result.screenShot.ratio - 2) <= 0.05
        ? '屏幕实测白页宽正好 2 倍 ✓'
        : '屏幕实测白页宽比值异常 ✗');
    }
    result.verdict = parts.join('；');
    console.log('\n结论：' + result.verdict);
    result.pass = !result.errors.length && rows.length > 0 && allOk &&
      !!(result.plusStep && result.plusStep.ok) &&
      !!(result.fitWidthCmd && result.fitWidthCmd.action === 'zoom' && result.fitExpect &&
        Math.abs(Number(result.fitWidthCmd.percent) - result.fitExpect.percent) < 0.011);
    save();
    console.log('详情：' + RESULT_FILE);
    app.exit(process.exitCode || 0);
  }
});
