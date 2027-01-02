'use strict';

/**
 * PDF 多标签缩放隔离性诊断（Electron）。
 *
 * 怀疑：Electron 的 setZoomLevel 落在 Chromium HostZoomMap（分区内按 host 记忆，
 * 所有同 origin 的 webContents 共享）。PDF 阅读器标签的 URL 一律是
 * mb-view://pdf/...，host 恒为 'pdf' —— 给 A 标签 setZoomLevel 可能会连带改掉
 * B 标签的缩放，这正是「多 PDF 切标签时反复变大变小」的候选根因。
 *
 * 验证三件事：
 *   1. 同 partition 下，给 A setZoomLevel(3)（≈172.8%），B 的 zoomFactor 是否跟着变；
 *   2. A 缩放后再新建一个同 partition 的 webview C 打开另一篇 PDF，
 *      C 的初始 zoomFactor 是否直接带着 A 的缩放（复现「打开第二篇就串台」）；
 *   3. 对照组：独立 partition（mb-pdf-iso）的 webview 是否不受影响。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron diag-pdf-zoom-isolation.js
 * 结果：%TEMP%/mb-pdf-zoom-isolation/result.json
 */
const { app, BrowserWindow, protocol, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-zoom-isolation');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

// 每轮从干净会话开始：上一轮 setZoomLevel 写入的 per_host_zoom_levels 会持久化
// 在 userData 里污染 baseline（这本身就是串台的证据之一）。
try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
const PDFURL = require('./pdf-url.js');

// 必须在 app ready 之前：不注册 standard scheme，__asset__ 子请求的 URL 解析不成立
cp.registerPrivileges(protocol);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const result = {
  at: new Date().toISOString(),
  baseline: null,
  afterSetOnA: null,
  newTabC: null,
  events: [],
  verdict: '',
  pass: false,
  errors: []
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}

setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 120000);

async function makePdf(winCache, html, file) {
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  fs.writeFileSync(file, await maker.webContents.printToPDF({ printBackground: true }));
  maker.destroy();
  return file;
}

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    cp.registerHandler(protocol); // 默认 session
    // 独立 partition 也要注册，否则 mb-view:// 在那个 session 里没有处理器
    cp.registerHandler(session.fromPartition('mb-pdf-iso').protocol);

    // guest 控制台消息直接打到本进程 stdout，便于定位 viewer 初始化失败
    app.on('web-contents-created', (_e, wc) => {
      if (wc.getType() !== 'webview') return;
      wc.on('console-message', (ev) => {
        console.log('[guest-console] ' + (ev.message || '').slice(0, 200));
      });
    });

    const win = new BrowserWindow({
      width: 1300,
      height: 900,
      show: false,
      webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false }
    });
    await win.loadURL('data:text/html,<body style="margin:0"></body>');

    const bookA = await makePdf(win, '<html><body><h1>文档A</h1><p style="font-size:20px">AAAAAAAA</p></body></html>', path.join(OUT_DIR, 'bookA.pdf'));
    const bookB = await makePdf(win, '<html><body><h1>文档B</h1><p style="font-size:20px">BBBBBBBB</p></body></html>', path.join(OUT_DIR, 'bookB.pdf'));

    const preloadUrl = require('node:url').pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
    const js = (code) => win.webContents.executeJavaScript(code);

    // 三个 webview：A/B 同默认分区，ISO 用独立分区
    const open = (id, pdfPath, partition) => js([
      '(() => {',
      '  const wv = document.createElement("webview");',
      '  wv.id = ' + JSON.stringify(id) + ';',
      (partition ? '  wv.setAttribute("partition", ' + JSON.stringify(partition) + ');' : ''),
      '  wv.setAttribute("src", ' + JSON.stringify(PDFURL.buildPdfViewUrl(pdfPath)) + ');',
      '  wv.setAttribute("preload", ' + JSON.stringify(preloadUrl) + ');',
      '  wv.style.cssText = "position:absolute;width:400px;height:700px;top:0;display:flex";',
      '  wv.style.left = (document.body.children.length * 420) + "px";',
      '  document.body.appendChild(wv);',
      '  return true;',
      '})()'
    ].filter(Boolean).join('\n'));

    await open('wvA', bookA, null);
    await open('wvB', bookB, null);

    // 按打开的文档归类 webview webContents
    const guests = () => webContents_all().filter((wc) => wc.getType() === 'webview');
    function webContents_all() { return require('electron').webContents.getAllWebContents(); }
    function byDoc(file) {
      const hit = guests().find((wc) => { try { return wc.getURL().indexOf(file) >= 0; } catch (_) { return false; } });
      return hit || null;
    }

    const readyStates = async () => {
      const out = {};
      for (const wc of guests()) {
        try {
          const u = wc.getURL();
          const st = await wc.executeJavaScript(
            'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState().ready : false'
          );
          out[u.indexOf('bookA') >= 0 ? 'A' : (u.indexOf('bookB') >= 0 ? 'B' : 'ISO')] = !!st;
        } catch (_) { /* 尚未就绪 */ }
      }
      return out;
    };

    let readyAll = false;
    for (let i = 0; i < 80 && !readyAll; i++) {
      await sleep(300);
      const st = await readyStates();
      readyAll = st.A && st.B;
      if (i === 20) {
        // 中途采样：看 guest 里到底是什么状态
        const probe = [];
        for (const wc of guests()) {
          try {
            probe.push(await wc.executeJavaScript(
              '(async () => JSON.stringify({' +
              ' rs: document.readyState, v: typeof window.__mbPdfViewer,' +
              ' scripts: [...document.scripts].map(s => s.src.slice(-20)),' +
              ' pdfjs: typeof window.pdfjsLib,' +
              ' fetchViewer: await fetch("mb-view://pdf/__asset__/pdf-viewer.js").then(r => r.status).catch(e => "ERR:" + e.message),' +
              ' err: window.__lastError || "" }))()'
            ));
          } catch (e) { probe.push('ERR ' + e.message); }
        }
        console.log('[diag] probe@6s: ' + probe.join(' | '));
      }
    }
    if (!readyAll) {
      const dbg = guests().map((wc) => {
        let url = ''; let ready = false;
        try { url = wc.getURL(); } catch (_) {}
        try { ready = !!wc.executeJavaScriptSync ? false : false; } catch (_) {}
        return { url: url.slice(0, 80), type: wc.getType() };
      });
      throw new Error('阅读器未就绪 guests=' + JSON.stringify(dbg));
    }

    const zoomOf = (wc) => { try { return Math.round(wc.getZoomFactor() * 1000) / 1000; } catch (e) { return String(e.message); } };
    const wcA = byDoc('bookA.pdf');
    const wcB = byDoc('bookB.pdf');
    if (!wcA || !wcB) throw new Error('webview webContents 归类失败');

    // B 的 zoom 事件监听：证据链
    wcB.on('zoom-changed', (_e, dir) => { result.events.push({ at: Date.now(), who: 'B', dir: dir }); });
    result.baseline = { A: zoomOf(wcA), B: zoomOf(wcB) };

    // 给 A 设 172.8%，观察 B
    wcA.setZoomLevel(3);
    await sleep(900);
    result.afterSetOnA = { levelSetOnA: 3, A: zoomOf(wcA), B: zoomOf(wcB) };

    // 再开一个同分区 C（模拟用户接着打开第二篇 PDF）
    const knownIds = new Set(guests().map((wc) => wc.id));
    await open('wvC', bookB, null);
    let wcC = null;
    for (let i = 0; i < 60 && !wcC; i++) {
      await sleep(300);
      const fresh = guests().find((wc) => !knownIds.has(wc.id));
      if (fresh && fresh.getURL().indexOf('.pdf') >= 0) wcC = fresh;
    }
    if (!wcC) throw new Error('C 标签未出现');
    await sleep(1200); // 等初始 zoom 生效
    result.newTabC = { expectedIfShared: 1.728, C: zoomOf(wcC) };

    // 对照组：独立分区 ISO 打开 A 的文档，确认不受影响
    knownIds.add(wcC.id);
    await open('wvISO', bookA, 'mb-pdf-iso');
    let wcISO = null;
    for (let i = 0; i < 60 && !wcISO; i++) {
      await sleep(300);
      const fresh = guests().find((wc) => !knownIds.has(wc.id));
      if (fresh && fresh.getURL().indexOf('.pdf') >= 0) wcISO = fresh;
    }
    if (!wcISO) throw new Error('ISO 标签未出现');
    await sleep(1200);
    result.isoControl = { expectedIfIsolated: 1, ISO: zoomOf(wcISO) };

    // 第二阶段：模拟 main.js 的注册路径 —— 分区 mb-pdf-iso2 不预注册，
    // 由宿主 will-attach-webview（attach 时、导航前）调用 registerHandler。
    // 验证 renderer.js createTab + main.js 兜底注册的完整链路时序成立。
    knownIds.add(wcISO.id);
    win.webContents.on('will-attach-webview', (_e, wp, params) => {
      const p = String(wp.partition || params.partition || '');
      if (/^mb-pdf-/.test(p)) {
        cp.registerHandler(session.fromPartition(p).protocol);
      }
    });
    await open('wvISO2', bookA, 'mb-pdf-iso2');
    let wcISO2 = null;
    for (let i = 0; i < 60 && !wcISO2; i++) {
      await sleep(300);
      const fresh = guests().find((wc) => !knownIds.has(wc.id));
      if (fresh && fresh.getURL().indexOf('.pdf') >= 0) wcISO2 = fresh;
    }
    if (!wcISO2) throw new Error('ISO2 标签未出现');
    await sleep(1200);
    const iso2Ready = await wcISO2.executeJavaScript(
      'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState().ready : false'
    );
    result.iso2AttachTimeRegistration = { ready: !!iso2Ready, zoom: zoomOf(wcISO2) };
    result.isoControl = { expectedIfIsolated: 1, ISO: zoomOf(wcISO) };

    const bFollowed = Math.abs(result.afterSetOnA.B - 1.728) < 0.02;
    const cInherited = Math.abs(result.newTabC.C - 1.728) < 0.02;
    const isoIsolated = Math.abs(result.isoControl.ISO - 1) < 0.02;
    const iso2Loaded = !!(result.iso2AttachTimeRegistration && result.iso2AttachTimeRegistration.ready);
    result.verdict = [
      'B 跟随 A 的 setZoomLevel: ' + (bFollowed ? '是（串台实锤）' : '否'),
      '新标签 C 初始就带 A 的缩放: ' + (cInherited ? '是（串台实锤）' : '否'),
      '独立分区 ISO 不受影响: ' + (isoIsolated ? '是（隔离有效）' : '否'),
      'attach 时注册分区处理器（模拟 main.js）: ' + (iso2Loaded ? '成立' : '失败')
    ].join('；');
    result.pass = isoIsolated && iso2Loaded;
    console.log('[diag] ' + result.verdict);
    console.log('[diag] baseline=' + JSON.stringify(result.baseline) +
      ' afterSetOnA=' + JSON.stringify(result.afterSetOnA) +
      ' C=' + JSON.stringify(result.newTabC) +
      ' ISO=' + JSON.stringify(result.isoControl));
    save();
    app.exit(0);
  } catch (e) {
    result.errors.push(String((e && e.stack) || e));
    save();
    console.error('[diag] FAILED: ' + String((e && e.message) || e));
    app.exit(1);
  }
});
