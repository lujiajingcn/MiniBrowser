'use strict';

/**
 * 浮层坐标换算诊断（Electron）：页面被放大时，浮层必须仍落在内容上。
 *
 * 复现的问题：本地文档在**非 100% 缩放**下选中文字，弹出的标注工具栏 /
 * 词典卡位置不对（整体偏到左上角，缩放越大偏得越远）。
 *
 * 原因：guest 上报的鼠标坐标是**页面 CSS 像素**，宿主用 webview.setZoomLevel()
 * 放大页面后，guest 的 1 CSS px 在宿主上占 zoom 倍的像素；旧代码把两者直接相加，
 * 于是浮层落在了「按未放大算」的位置。
 *
 * 验证：
 *  1. 100% / 144% / 200% 三档缩放下，标注工具栏都落在正确位置
 *  2. 「不换算」的位置确实偏出一个 zoom 倍（说明这条用例能抓住回归）
 *  3. guest 上报的坐标带上了 dpr（换算的数据来源）
 *
 * 选区用 guest 内的真实 Range 建立、mouseup 用脚本派发：
 * sendInputEvent 的坐标空间在页面缩放下不好判定，而本诊断要验的是
 * 「宿主拿到 guest 坐标后怎么换算」这一段，用确定性的输入更可靠。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-guest-coords.js
 * 结果：%TEMP%/mb-guest-coords-diag/result.json
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-guest-coords-diag');
// 宿主页放在工程根目录：preload 注入的 UI 脚本是相对路径加载的
const HOST_HTML = path.join(ROOT, '__guest_coords_diag_host.html');
const DOC_TXT = path.join(OUT_DIR, 'doc.txt');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? '  → ' + d : ''));
  if (!ok) process.exitCode = 1;
}

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // 多行文本：诊断先把目标词滚到视口中间，缩放带来的纵向偏差才够大
  const lines = [];
  for (let i = 0; i < 60; i++) {
    lines.push(i === 30
      ? 'The quick brown fox jumps over the lazy dog near the river bank.'
      : 'Filler line ' + (i + 1) + ' of the sample document used by the coordinate diagnostic.');
  }
  fs.writeFileSync(DOC_TXT, lines.join('\n') + '\n', 'utf8');
  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>guest coords diag</title>',
    '<style>body{margin:0}.toolbar{display:flex;height:56px}.extra-buttons{display:flex;gap:4px}',
    'webview{position:absolute;left:0;top:60px;width:900px;height:620px}</style></head><body>',
    '<div class="toolbar"><div class="extra-buttons"></div></div>',
    '<webview id="doc" class="active" preload="' + preloadUrl + '" src="' + pathToFileURL(DOC_TXT).href + '"></webview>',
    '</body></html>'
  ].join('\n'), 'utf8');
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
    'mb-progress-get': async () => ({ ok: true, record: null }),
    'mb-progress-save': async () => ({ ok: true }),
    'mb-book-index-status': async () => ({ ok: true, status: 'ready', totalPages: 1, imagePages: 0 }),
    'mb-book-index-ensure': async () => ({ ok: true }),
    'mb-book-summary-status': async () => ({ ok: true, stats: { blockCount: 1 } }),
    'mb-book-summary-build': async () => ({ ok: true }),
    'mb-dict-lookup': async (_e, word) => ({
      ok: true, found: true, word,
      entries: [{ phonetic: 'kwɪk', translation: '快的', tags: ['CET4'] }]
    }),
    'mb-dict-translate': async () => ({ ok: false, error: '诊断不调用模型' }),
    'mb-agent-sessions-list': async () => ({ ok: true, sessions: [] })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

/**
 * 在 guest 里真实建立选区（Range），再在选区末尾派发一个 mouseup。
 * guest 的 mouseup 处理器会把选区与鼠标坐标一起上报给宿主。
 * 返回选区右端的 guest CSS 坐标。
 */
async function selectAndReport(guest, word) {
  const js = '(' + function () {
    const word = arguments[0];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node; let idx = -1;
    while ((node = walker.nextNode())) {
      const i = (node.nodeValue || '').indexOf(word);
      if (i >= 0) { idx = i; break; }
    }
    if (idx < 0) return JSON.stringify({ ok: false, error: 'word not found' });
    const r = document.createRange();
    r.setStart(node, idx);
    r.setEnd(node, idx + word.length);
    // 先滚到视口中间：既保证 elementFromPoint 能命中，也让纵向偏差够大
    const el = node.parentElement;
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    const b = r.getBoundingClientRect();
    const x = Math.round(b.right - 1);
    const y = Math.round(b.top + b.height / 2);
    const target = document.elementFromPoint(x, y) || document.body;
    target.dispatchEvent(new MouseEvent('mouseup', {
      clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true
    }));
    return JSON.stringify({ ok: true, x: x, y: y, text: sel.toString() });
  } + ')(' + JSON.stringify(word) + ')';
  const raw = await guest.executeJavaScript(js);
  return raw ? JSON.parse(raw) : { ok: false, error: 'no result' };
}

async function runCase(win, guest, zoomFactor, label) {
  // 设置缩放：setZoomLevel 的档位 n 对应 1.2^n 倍
  guest.setZoomLevel(Math.log(zoomFactor) / Math.log(1.2));
  await sleep(700);

  const metrics = JSON.parse(await guest.executeJavaScript(
    'JSON.stringify({dpr: window.devicePixelRatio, clientW: document.documentElement.clientWidth})'
  ) || '{}');
  const hostDpr = await win.webContents.executeJavaScript('window.devicePixelRatio || 1');
  const factor = metrics.dpr / hostDpr;

  // 清掉上一次的浮层与上报
  await win.webContents.executeJavaScript([
    '(function(){',
    '  window.__gcPayload = null;',
    '  var t = document.getElementById("mb-anno-toolbar");',
    '  if (t) { t.classList.add("hidden"); t.style.left = ""; t.style.top = ""; }',
    '  return true;',
    '})()'
  ].join('\n'));
  await sleep(200);

  const sel = await selectAndReport(guest, 'quick');
  if (!sel.ok) {
    check(label + '：guest 能建立选区', false, sel.error || '未知');
    return;
  }
  await sleep(800);

  const payload = await win.webContents.executeJavaScript('JSON.stringify(window.__gcPayload || null)');
  const noPayload = !payload || payload === 'null';
  const tb = JSON.parse(await win.webContents.executeJavaScript([
    '(function(){',
    '  var t = document.getElementById("mb-anno-toolbar");',
    '  if (!t) return JSON.stringify(null);',
    '  var r = t.getBoundingClientRect();',
    '  return JSON.stringify({ left: r.left, top: r.top, shown: !t.classList.contains("hidden") });',
    '})()'
  ].join('\n')) || 'null');
  const wvRect = JSON.parse(await win.webContents.executeJavaScript(
    'JSON.stringify(document.getElementById("doc").getBoundingClientRect())'
  ) || '{}');

  if (noPayload) {
    check(label + '：宿主收到选区上报', false, '没有 mb-anno-selection 上报');
    return;
  }
  const p = JSON.parse(payload);

  // 正确位置：guest CSS px × 缩放倍数 + webview 在宿主里的位置
  const expectedLeft = wvRect.left + p.x * factor;
  const expectedTop = wvRect.top + p.y * factor + 12;
  const naiveLeft = wvRect.left + p.x;      // 旧行为（不换算）
  const naiveTop = wvRect.top + p.y + 12;

  check(label + '：guest 上报带 dpr', p.dpr > 0 && Math.abs(p.dpr - metrics.dpr) < 0.01,
    'payload.dpr=' + p.dpr + ' guest.dpr=' + metrics.dpr);
  check(label + '：选中的就是目标词',
    !!(p.anchor && p.anchor.text && p.anchor.text.indexOf('quick') >= 0),
    JSON.stringify(p.anchor && p.anchor.text));
  check(label + '：标注工具栏落在正确位置',
    !!tb && tb.shown && Math.abs(tb.left - expectedLeft) <= 2 && Math.abs(tb.top - expectedTop) <= 2,
    'toolbar=(' + (tb ? Math.round(tb.left) + ',' + Math.round(tb.top) : 'null') + ')' +
    ' expected=(' + Math.round(expectedLeft) + ',' + Math.round(expectedTop) + ')' +
    ' 不换算会是=(' + Math.round(naiveLeft) + ',' + Math.round(naiveTop) + ')');
  if (zoomFactor !== 1) {
    check(label + '：不换算的位置确实偏了（说明这条用例能抓住回归）',
      Math.abs(naiveLeft - expectedLeft) > 20 || Math.abs(naiveTop - expectedTop) > 20,
      '偏差=' + Math.round(Math.abs(naiveLeft - expectedLeft)) + ',' + Math.round(Math.abs(naiveTop - expectedTop)));
  }
}

app.whenReady().then(async () => {
  let win = null;
  try {
    setupIpc();
    writeFixtures();
    win = new BrowserWindow({
      width: 1000, height: 800, show: false,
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

    // 捕获 guest 上报的选区坐标
    await win.webContents.executeJavaScript([
      '(function(){',
      '  window.__gcPayload = null;',
      '  var wv = document.getElementById("doc");',
      '  wv.addEventListener("ipc-message", function(e){',
      '    if (e.channel === "mb-anno-selection") window.__gcPayload = (e.args && e.args[0]) || null;',
      '  });',
      '  return true;',
      '})()'
    ].join('\n'));

    const wcId = await win.webContents.executeJavaScript('document.getElementById("doc").getWebContentsId()');
    const guest = webContents.fromId(wcId);
    if (!guest) {
      check('拿到 guest webContents', false, '为空');
    } else {
      await runCase(win, guest, 1, '100% 缩放');
      await runCase(win, guest, 2, '200% 缩放');
      await runCase(win, guest, 1.44, '144% 缩放');
    }
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    result.pass = result.cases.length > 0 && result.cases.every((c) => c.ok) && !result.errors.length;
    try { fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8'); } catch (_) { /* ignore */ }
    console.log('\n结果：' + (result.pass ? '✅ 全部通过' : '❌ 有失败项'));
    console.log('详情：' + RESULT_FILE);
    cleanupFixtures();
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(process.exitCode || 0);
  }
});
