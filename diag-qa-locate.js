'use strict';
/**
 * 诊断：智能体问答「定位原文」（本地 PDF 选区锚点 → 会话消息 → 跳回原文）。
 *
 * 覆盖：
 *  1. 真实 PDF 阅读器里选中某页文字 → guest 上报的选区锚点带 page（页码）与文本偏移；
 *  2. 宿主 window.mbAgentHost.locateAnchor(anchor) → 切到文档标签、guest 按锚点
 *     滚动到原文并闪烁高亮（临时 span，约 1.8 秒后自动清理）；
 *  3. 偏移失效时按前后文重定位仍能命中；
 *  4. 文档不在 / 锚点非法时返回明确错误。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-qa-locate.js
 * 结果：%TEMP%/mb-qa-locate/result.json
 */

const { app, BrowserWindow, protocol, webContents, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-qa-locate');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const PAGES = 10;
const TARGET_PAGE = 7;

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const L = (arr) => arr.join('\n');

const result = {
  at: new Date().toISOString(),
  viewerReady: false,
  anchor: null,
  locate: null,
  flash: null,
  cleanup: null,
  fallback: null,
  errors: [],
  pass: false
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
function finish(code) {
  save();
  setTimeout(() => app.exit(code || 0), 250);
}
setTimeout(() => { result.errors.push('watchdog'); finish(1); }, 150000);

function findGuest() {
  const list = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview');
  return list.find((wc) => {
    try { return /^mb-view:\/\/pdf\//i.test(wc.getURL() || ''); } catch (_) { return false; }
  }) || null;
}

app.whenReady().then(async () => {
  cp.registerHandler(protocol);
  try { require('./annotations.js').setupAnnotations(); } catch (_) { /* 标注 IPC 非必需 */ }
  // 智能体面板联动：只记录 agentChat 入参，不真的请求模型（返回失败即可收场）
  ipcMain.handle('mb-agent-chat', (_e, payload) => {
    const ctx = (payload && payload.context) || {};
    const a = ctx.anchor || null;
    result.agentPayload = {
      text: String((payload && payload.text) || '').slice(0, 80),
      url: String(ctx.url || ''),
      selection: String(ctx.selection || '').slice(0, 40),
      anchorPage: a ? Number(a.page) || 0 : 0,
      anchorStart: a ? Number(a.start) || 0 : 0,
      anchorDocKey: a ? String(a.docKey || '') : ''
    };
    return { ok: false, error: 'diag-stop' };
  });
  ipcMain.handle('mb-agent-sessions-list', () => []);

  const win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  // 造多页 PDF：每页正文不同，便于验证跳转确实落在目标页
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    ['<html><body>'].concat(Array.from({ length: PAGES }, (_, i) =>
      '<h1>第' + (i + 1) + '章 定位测试</h1>' +
      '<p style="font-size:20px">第' + (i + 1) + '章的正文内容 TARGETMARK' + (i + 1) +
      ' 用于验证问答定位能否回到原文位置。</p>' +
      (i < PAGES - 1 ? '<div style="page-break-before:always"></div>' : '')
    )).concat(['</body></html>']).join('')
  ));
  const pdfPath = path.join(OUT_DIR, 'qa-locate.pdf');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
  maker.destroy();

  const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
  const docKey = PDFURL.docKeyOf(viewerUrl);
  result.viewerUrl = viewerUrl;

  await win.loadFile(path.join(ROOT, 'index.html'));
  await sleep(1200);
  // 让渲染层按「上次阅读文档」把这份 PDF 作为真实标签页打开
  await js('(() => { try { localStorage.setItem("mb_last_reading_doc", ' +
    JSON.stringify(JSON.stringify({ url: viewerUrl, title: 'diag-qa' })) + '); } catch (e) {} return true; })()');
  win.webContents.reload();
  await new Promise((resolve) => {
    let done = false;
    const fn = () => { if (done) return; done = true; resolve(); };
    win.webContents.once('did-finish-load', fn);
    setTimeout(fn, 8000);
  });

  // 等阅读器就绪 + 目标页文本层建好
  let guest = null;
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    guest = findGuest();
    if (!guest) continue;
    try {
      const st = await guest.executeJavaScript(L([
        '(() => {',
        '  const v = window.__mbPdfViewer;',
        '  if (!v || !v.getState) return { ready: false };',
        '  const s = v.getState();',
        '  const spans = document.querySelectorAll(\'.page[data-page-number="' + TARGET_PAGE + '"] .textLayer span\').length;',
        '  return { ready: !!(s && s.ready), spans };',
        '})()'
      ]));
      if (st && st.ready && st.spans > 0) { result.viewerReady = true; break; }
    } catch (_) { /* loading */ }
  }
  if (!result.viewerReady) {
    result.errors.push('PDF 阅读器/文本层未就绪');
    finish(1);
    return;
  }

  // 宿主侧监听 webview 上报的选区锚点
  await js(L([
    '(() => {',
    '  window.__diagSel = null;',
    '  document.querySelectorAll("webview").forEach((w) => {',
    '    w.addEventListener("ipc-message", (e) => {',
    '      if (e.channel === "mb-anno-selection" && e.args && e.args[0] && e.args[0].anchor) {',
    '        window.__diagSel = e.args[0];',
    '      }',
    '    });',
    '  });',
    '  return true;',
    '})()'
  ]));

  // 跳到目标页，滚到顶部后选中该页一段文字并模拟 mouseup 触发锚点上报
  await guest.executeJavaScript('window.__mbPdfViewer.goToPage(' + TARGET_PAGE + '); true');
  await sleep(900);
  await guest.executeJavaScript('window.scrollTo(0, 0); true');
  await sleep(300);

  const selInfo = await guest.executeJavaScript(L([
    '(function () {',
    '  const page = document.querySelector(\'.page[data-page-number="' + TARGET_PAGE + '"]\');',
    '  if (!page) return { error: "no page" };',
    '  const spans = Array.prototype.slice.call(page.querySelectorAll(".textLayer span"))',
    '    .filter((s) => (s.textContent || "").trim().length >= 4);',
    '  if (!spans.length) return { error: "no spans" };',
    '  const span = spans[Math.min(1, spans.length - 1)];',
    '  const r = document.createRange();',
    '  r.selectNodeContents(span);',
    '  const sel = window.getSelection();',
    '  sel.removeAllRanges(); sel.addRange(r);',
    '  const txt = r.toString();',
    '  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 200, clientY: 200 }));',
    '  return { text: txt };',
    '})()'
  ]));
  await sleep(500);
  const sel = await js('window.__diagSel || null');
  const anchor = sel && sel.anchor ? sel.anchor : null;
  result.anchor = anchor ? {
    page: anchor.page, start: anchor.start, end: anchor.end,
    text: String(anchor.text || '').slice(0, 40),
    hasPrefix: !!(anchor.prefix && anchor.suffix)
  } : null;
  result.selection = selInfo ? { text: String(selInfo.text || '').slice(0, 40), error: selInfo.error || '' } : null;
  if (!anchor) {
    result.errors.push('未捕获到选区锚点');
    finish(1);
    return;
  }

  const fullAnchor = Object.assign({}, anchor, { docKey, docTitle: 'diag-qa', page: TARGET_PAGE });

  // 1) 正常定位：从顶部跳到第 7 页原文并闪烁
  // 隐藏窗口里 Chromium 会暂停 requestAnimationFrame，smooth 滚动不推进；
  // 以「透明且不抢焦点」的可见态运行，模拟真实使用。
  try { win.setOpacity(0); win.showInactive(); } catch (_) { /* ignore */ }
  await sleep(400);
  await guest.executeJavaScript('window.scrollTo(0, 0); true');
  await sleep(250);
  const jump = await js('window.mbAgentHost.locateAnchor(' + JSON.stringify(fullAnchor) + ')');
  result.locate = jump || null;
  await sleep(900);
  const flash = await guest.executeJavaScript(L([
    '(function () {',
    '  const els = document.querySelectorAll(\'[data-anno-id^="mb-qa-locate-"]\');',
    '  const first = els[0];',
    '  const r = first ? first.getBoundingClientRect() : null;',
    '  return { count: els.length, top: r ? r.top : null, bottom: r ? r.bottom : null,',
    '    scrollY: window.scrollY, vh: window.innerHeight };',
    '})()'
  ]));
  result.flash = flash || null;

  // 2) 高亮自动清理
  await sleep(1500);
  const cleanup = await guest.executeJavaScript(
    'document.querySelectorAll(\'[data-anno-id^="mb-qa-locate-"]\').length'
  );
  result.cleanup = { remaining: cleanup };

  // 3) 偏移失效兜底：start/end 故意写错，靠 text + prefix/suffix 重新定位
  const broken = Object.assign({}, fullAnchor, { start: 99999999, end: 100000000 });
  const jump2 = await js('window.mbAgentHost.locateAnchor(' + JSON.stringify(broken) + ')');
  result.fallback = jump2 || null;
  await sleep(600);
  const flash2 = await guest.executeJavaScript(
    'document.querySelectorAll(\'[data-anno-id^="mb-qa-locate-"]\').length'
  );
  result.fallbackFlash = flash2;

  // 4) 错误路径：文档不在 / 锚点非法
  const missing = await js('window.mbAgentHost.locateAnchor(' + JSON.stringify(
    Object.assign({}, fullAnchor, { docKey: 'file:///C:/no-such-doc.pdf' })
  ) + ')');
  const invalid = await js('window.mbAgentHost.locateAnchor({ start: 5, end: 3 })');
  result.missing = missing || null;
  result.invalid = invalid || null;

  // 5) 智能体侧联动：mbAgentAsk 带锚点 → agentChat 上下文含锚点 + 气泡出现「定位原文」→ 点击回跳
  await guest.executeJavaScript('window.scrollTo(0, 0); true');
  await sleep(250);
  await js('(() => { window.mbAgentAsk(' +
    JSON.stringify(String(anchor.text || '')) + ', ' +
    JSON.stringify({ url: viewerUrl, title: 'diag-qa', anchor: fullAnchor }) + ', ' +
    '{ autoSend: true }); return true; })()');
  await sleep(1200);
  const btnInfo = await js(L([
    '(() => {',
    '  const btns = document.querySelectorAll(".ag-locate-btn");',
    '  const b = btns[btns.length - 1];',
    '  return { count: btns.length, text: b ? b.textContent : "" };',
    '})()'
  ]));
  result.locateBtn = btnInfo || null;
  const clicked = await js(L([
    '(() => {',
    '  const btns = document.querySelectorAll(".ag-locate-btn");',
    '  const b = btns[btns.length - 1];',
    '  if (!b) return false;',
    '  b.click();',
    '  return true;',
    '})()'
  ]));
  result.btnClick = clicked;
  await sleep(1400);
  result.btnNote = await js(
    '(() => { const ns = document.querySelectorAll(".ag-note"); return ns.length ? ns[ns.length - 1].textContent : ""; })()'
  );
  result.btnScrollY = await guest.executeJavaScript('window.scrollY');

  const fails = [];
  if (result.anchor.page !== TARGET_PAGE) fails.push('选区锚点页码不是 ' + TARGET_PAGE);
  if (!(anchor.end > anchor.start)) fails.push('选区偏移无效');
  if (!result.locate || !result.locate.ok) fails.push('定位失败：' + JSON.stringify(result.locate));
  if (result.locate && result.locate.page !== TARGET_PAGE) fails.push('定位返回页码不对');
  if (!result.flash || result.flash.count < 1) fails.push('未出现定位高亮');
  if (result.flash && !(typeof result.flash.top === 'number' &&
      result.flash.top < result.flash.vh && result.flash.bottom > 0)) {
    fails.push('高亮不在视口内（' + JSON.stringify(result.flash) + '）');
  }
  if (!result.flash || !(result.flash.scrollY > 300)) fails.push('页面没有滚动到目标位置');
  if (!result.cleanup || result.cleanup.remaining !== 0) fails.push('临时高亮未清理');
  if (!result.fallback || !result.fallback.ok) fails.push('前后文兜底定位失败');
  if (!(result.fallbackFlash > 0)) fails.push('兜底定位未出现高亮');
  if (!result.missing || result.missing.ok !== false) fails.push('文档不在时未报错');
  if (!result.invalid || result.invalid.ok !== false) fails.push('非法锚点未报错');
  if (!result.agentPayload) fails.push('未收到 agentChat 调用');
  if (result.agentPayload && result.agentPayload.anchorPage !== TARGET_PAGE) {
    fails.push('agentChat 上下文缺少锚点页码（' + JSON.stringify(result.agentPayload) + '）');
  }
  if (result.agentPayload && !result.agentPayload.selection) fails.push('agentChat 上下文缺少选中文字');
  if (!result.locateBtn || result.locateBtn.count < 1) fails.push('用户气泡下没有「定位原文」按钮');
  if (result.locateBtn && String(result.locateBtn.text || '').indexOf('第 ' + TARGET_PAGE + ' 页') < 0) {
    fails.push('定位按钮未标出页码（' + JSON.stringify(result.locateBtn) + '）');
  }
  if (!result.btnClick) fails.push('定位按钮点击失败');
  if (String(result.btnNote || '').indexOf('已定位') < 0) fails.push('点击定位后没有成功提示（' + result.btnNote + '）');
  if (!(result.btnScrollY > 300)) fails.push('点击定位后文档没有滚动（scrollY=' + result.btnScrollY + '）');

  result.fails = fails;
  result.pass = fails.length === 0;
  finish(result.pass ? 0 : 1);
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  result.pass = false;
  finish(1);
});
