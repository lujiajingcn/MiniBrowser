'use strict';
/**
 * 诊断：文档库副本的「文档身份（docKey）」一致性 —— 会话绑定与问答标记不断链。
 *
 * 背景：文档库副本的阅读器 URL 带 ?mbKey=原文档 docKey；选区锚点（anchor.docKey）、
 * 标注、进度都用原文档 docKey。旧版会话绑定把副本的 file URL 写成了会话 docKey，
 * 导致 listQaMarkers 按原 docKey 查不到会话、文档内常驻问答标记不出现。
 *
 * 覆盖：
 *  A 旧会话（docKey=副本 file URL）在文档库副本（?mbKey=原）打开时：
 *    - 宿主 mbQaMarks.getDocKey() = 原文档 docKey；
 *    - 会话里的锚点提问在 guest 里铺出 .mb-qa-mark（文本命中原文）；
 *    - 标记不等全书文本层建完（mb-anno-text-ready）就先落地（逐页 progress 重试）；
 *  B 新口径会话（docKey=原文档 docKey）同样命中，两条会话的标记都在；
 *  C sessionForDoc 兼容：agentSessionForDoc({ url: 副本URL }) 命中旧会话（created=false）；
 *  D 普通本地 PDF（无 mbKey）docKey 仍是 file:// 原路径，行为不变。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-qa-dockey.js
 * 结果：%TEMP%/mb-qa-dockey/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
// 先建目录再解 8.3 短名（os.tmpdir() 在 Windows 可能是 LUJIAJ~1）：
// 短名/长名混用会让 file:// docKey 对不上（真实数据里都是长名）。
const OUT_RAW = path.join(os.tmpdir(), 'mb-qa-dockey');
try { fs.mkdirSync(OUT_RAW, { recursive: true }); } catch (_) { /* ignore */ }
const OUT_DIR = (() => {
  try { return fs.realpathSync.native ? fs.realpathSync.native(OUT_RAW) : fs.realpathSync(OUT_RAW); } catch (_) { return OUT_RAW; }
})();
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const PAGES = 300;
const LIB_ID = 'a'.repeat(32);
const SESSION_OLD = 'sess-1798300000000-a0b1c2';
const SESSION_NEW = 'sess-1798300000001-d3e4f5';

process.env.MB_SESSIONS_DIR = path.join(OUT_DIR, 'sessions');
process.env.MB_DOC_LIBRARY_DIR = path.join(OUT_DIR, 'doclibrary');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const result = {
  at: new Date().toISOString(),
  viewerReady: false,
  qaUiReady: false,
  docKey: null,
  oldSession: null,
  newSession: null,
  earlyApply: null,
  sessionForDoc: null,
  plainPdf: null,
  fails: [],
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
function exp(cond, msg) {
  if (!cond) result.fails.push(msg);
}
setTimeout(() => { result.errors.push('watchdog'); finish(1); }, 170000);

let win = null;
const host = (code) => win.webContents.executeJavaScript(code);

async function waitHost(expr, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await host(expr);
      if (v) return v;
    } catch (_) { /* loading */ }
    await sleep(120);
  }
  return null;
}

function findGuest(prefix) {
  const list = require('electron').webContents.getAllWebContents()
    .filter((wc) => wc.getType() === 'webview');
  return list.find((wc) => {
    try { return String(wc.getURL() || '').startsWith(prefix); } catch (_) { return false; }
  }) || null;
}

async function waitGuest(guest, js, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await guest.executeJavaScript(js);
      if (v) return v;
    } catch (_) { /* loading */ }
    await sleep(120);
  }
  return null;
}

/** 等 guest 页面里出现至少 n 个 .mb-qa-mark，返回快照。 */
async function waitMarks(guest, n, ms) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    try {
      last = await guest.executeJavaScript('(() => { const ms = Array.prototype.slice.call(document.querySelectorAll("[data-qa-mark]")); return { n: ms.length, text: ms.map((m) => m.textContent || "").join("|"), pages: ms.map((m) => { const p = m.closest(".page"); return p ? p.getAttribute("data-page-number") : ""; }) }; })()');
      if (last && last.n >= n) return last;
    } catch (_) { /* loading */ }
    await sleep(150);
  }
  return last;
}

/** 选中 guest 某页含 marker 的文本层 span → 触发 mouseup → 返回 host 收到的选区锚点。 */
async function captureAnchor(guest, pageNo, marker) {
  await guest.executeJavaScript('window.__mbPdfViewer.goToPage(' + pageNo + '); true');
  await sleep(500);
  await host('window.__diagSel = null; true');
  await guest.executeJavaScript([
    '(function () {',
    '  const page = document.querySelector(\'.page[data-page-number="' + pageNo + '"]\');',
    '  if (!page) return { error: "no page" };',
    '  const spans = Array.prototype.slice.call(page.querySelectorAll(".textLayer span"))',
    '    .filter((s) => (s.textContent || "").trim().length >= 4);',
    '  if (!spans.length) return { error: "no spans" };',
    '  const span = spans.find((s) => (s.textContent || "").indexOf(' + JSON.stringify(marker) + ') >= 0) || spans[0];',
    '  const r = document.createRange();',
    '  r.selectNodeContents(span);',
    '  const sel = window.getSelection();',
    '  sel.removeAllRanges(); sel.addRange(r);',
    '  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 200, clientY: 200 }));',
    '  return { text: r.toString() };',
    '})()'
  ].join('\n'));
  await sleep(500);
  await guest.executeJavaScript('try { window.getSelection().removeAllRanges(); } catch (e) {} true');
  await host('(() => { const t = document.querySelector("#mb-anno-toolbar"); if (t) t.classList.add("hidden"); return true; })()');
  return host('window.__diagSel || null');
}

function makeSession(id, docKey, anchor, question, at) {
  return {
    id,
    title: 'diag ' + id.slice(-3),
    titleSource: 'manual',
    source: 'apikey',
    sourceUrl: '',
    sourceTitle: '',
    sourceHost: '',
    sourceScanned: true,
    createdAt: at - 1000,
    updatedAt: at,
    docKey,
    docTitle: 'diag-qa-dockey',
    messages: [
      { role: 'user', content: question, displayText: question, at, anchor },
      { role: 'assistant', content: '回答', at: at + 1 }
    ]
  };
}

app.whenReady().then(async () => {
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(path.join(OUT_DIR, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'orig'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'doclibrary', 'docs', LIB_ID), { recursive: true });
  cp.registerHandler(protocol);
  require('./agent-core.js').setupAgent();

  win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  // 造多页 PDF（每页唯一标记词）
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    ['<html><body>'].concat(Array.from({ length: PAGES }, (_, i) =>
      '<h1>第' + (i + 1) + '章 docKey 测试</h1>' +
      '<p style="font-size:20px">第' + (i + 1) + '页正文 TARGETMARK' + (i + 1) + ' 用于验证问答标记与 docKey 归一化。</p>' +
      (i < PAGES - 1 ? '<div style="page-break-before:always"></div>' : '')
    )).concat(['</body></html>']).join('')
  ));
  const pdfBuf = await maker.webContents.printToPDF({ printBackground: true });
  maker.destroy();

  // 原文件（模拟 G:/ 原路径）与文档库副本（不同路径，同内容）
  const origPath = path.join(OUT_DIR, 'orig', 'book.pdf');
  fs.writeFileSync(origPath, pdfBuf);
  const origDocKey = pathToFileURL(origPath).href;
  const copyPath = path.join(OUT_DIR, 'doclibrary', 'docs', LIB_ID, 'book.pdf');
  fs.writeFileSync(copyPath, pdfBuf);
  const copyFileUrl = pathToFileURL(copyPath).href;
  fs.writeFileSync(path.join(OUT_DIR, 'doclibrary', 'index.json'), JSON.stringify({
    version: 1,
    docs: [{
      id: LIB_ID,
      name: 'book.pdf',
      ext: 'pdf',
      kind: 'pdf',
      size: pdfBuf.length,
      sha256: crypto.createHash('sha256').update(pdfBuf).digest('hex'),
      originalPath: origPath,
      docKey: origDocKey,
      storedRel: path.join('docs', LIB_ID, 'book.pdf'),
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString()
    }]
  }, null, 2));

  // 文档库打开副本时的阅读器 URL（带 ?mbKey=原文档 docKey）
  const libUrl = PDFURL.buildPdfViewUrl(copyPath) + '?mbKey=' + encodeURIComponent(origDocKey) + '#page=1';
  const plainUrl = PDFURL.buildPdfViewUrl(origPath) + '#page=1';

  await win.loadFile(path.join(ROOT, 'index.html'));
  await sleep(1200);
  await host('(() => { try { localStorage.setItem("mb_last_reading_doc", ' +
    JSON.stringify(JSON.stringify({ url: libUrl, title: 'diag-qa-dockey' })) + '); } catch (e) {} return true; })()');
  win.webContents.reload();
  await new Promise((resolve) => {
    let done = false;
    const fn = () => { if (done) return; done = true; resolve(); };
    win.webContents.once('did-finish-load', fn);
    setTimeout(fn, 8000);
  });
  try { win.setOpacity(0); win.showInactive(); } catch (_) { /* ignore */ }
  await sleep(600);

  // 1) 等阅读器出现且第 1 页文本层就绪（不等全书 ready）
  let guest = null;
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    guest = findGuest('mb-view://pdf/');
    if (!guest) continue;
    try {
      const ok = await guest.executeJavaScript('!!(window.__mbPdfViewer && window.__mbPdfViewer.getState && window.__mbPdfViewer.getState().total && document.querySelector(\'.page[data-page-number="1"] .textLayer span\'))');
      if (ok) { result.viewerReady = true; break; }
    } catch (_) { /* loading */ }
  }
  if (!result.viewerReady) {
    result.errors.push('PDF 阅读器/第 1 页文本层未就绪');
    finish(1);
    return;
  }
  result.qaUiReady = !!(await waitHost('typeof window.mbQaMarks === "object" && typeof window.electronAPI === "object"', 8000));
  if (!result.qaUiReady) {
    result.errors.push('问答标记 UI 未注入（qa-mark-ui.js）');
    finish(1);
    return;
  }

  // 宿主监听：选区锚点 + 文本层全量就绪信号（判断标记是否「不等全书建完」）
  await host([
    '(() => {',
    '  window.__diagSel = null; window.__diagTextReady = false;',
    '  document.querySelectorAll("webview").forEach((w) => {',
    '    w.addEventListener("ipc-message", (e) => {',
    '      if (e.channel === "mb-anno-selection" && e.args && e.args[0] && e.args[0].anchor) window.__diagSel = e.args[0];',
    '      if (e.channel === "mb-anno-text-ready") window.__diagTextReady = true;',
    '    });',
    '  });',
    '  return true;',
    '})()'
  ].join('\n'));

  // 2) 抓第 1 页真实选区锚点（docKey 由 renderer 填 = 原文档 docKey）
  const sel1 = await captureAnchor(guest, 1, 'TARGETMARK1');
  const anchor1 = sel1 && sel1.anchor ? sel1.anchor : null;
  if (!anchor1) {
    result.errors.push('未捕获到第 1 页选区锚点');
    finish(1);
    return;
  }
  const anchorForNew = {
    docKey: origDocKey,
    docTitle: 'diag-qa-dockey',
    page: 2,
    start: 9999999,
    end: 10000000,
    prefix: '第2页正文 ',
    suffix: ' 用于验证',
    scrollY: 0,
    heading: '',
    text: 'TARGETMARK2'
  };

  // 3) 旧口径会话：docKey = 副本 file URL（旧版误存），anchor.docKey = 原文档 docKey
  fs.writeFileSync(path.join(OUT_DIR, 'sessions', SESSION_OLD + '.json'), JSON.stringify(
    makeSession(SESSION_OLD, copyFileUrl, Object.assign({}, anchor1, { docKey: origDocKey }), '旧口径问题：这段是什么？', 1798300000000)
  ));
  // 新口径会话：docKey = 原文档 docKey
  fs.writeFileSync(path.join(OUT_DIR, 'sessions', SESSION_NEW + '.json'), JSON.stringify(
    makeSession(SESSION_NEW, origDocKey, anchorForNew, '新口径问题：第二页呢？', 1798300000001)
  ));

  // 4) 刷新标记：应立刻命中（不等全书文本层 ready）
  await host('window.dispatchEvent(new CustomEvent("mb-qa-markers-changed")); true');
  const marks = await waitMarks(guest, 2, 15000);
  const st = JSON.parse(await host('JSON.stringify({ docKey: window.mbQaMarks.getDocKey(), markers: window.mbQaMarks.getMarkers().map((m) => ({ key: m.key, page: m.anchor && m.anchor.page, text: String(m.anchor && m.anchor.text || "").slice(0, 30) })), textReady: window.__diagTextReady })'));
  const readyNow = await guest.executeJavaScript('!!(window.__mbPdfViewer && window.__mbPdfViewer.getState && window.__mbPdfViewer.getState().ready)');
  result.docKey = st.docKey;
  result.oldSession = { marks: marks ? marks.n : 0, text: marks ? marks.text : '', pages: marks ? marks.pages : [] };
  result.earlyApply = { textReady: st.textReady, viewerReady: readyNow };

  exp(st.docKey === origDocKey, 'A1：文档库副本的 docKey 应为原文档 docKey，实际 ' + st.docKey);
  exp(st.markers.length === 2, 'A2：应同时命中旧口径与新口径两条会话的标记，实际 ' + JSON.stringify(st.markers));
  exp(!!marks && marks.n >= 2, 'A3：guest 应铺出至少 2 个问答标记，实际 ' + JSON.stringify(marks));
  exp(!!marks && marks.text.indexOf('TARGETMARK1') >= 0 && marks.text.indexOf('TARGETMARK2') >= 0,
    'A4：标记应落在两处原文上（TARGETMARK1 / TARGETMARK2），实际 ' + (marks ? marks.text : ''));
  exp(!!marks && marks.pages.indexOf('1') >= 0 && marks.pages.indexOf('2') >= 0,
    'A5：标记应分别位于第 1 页与第 2 页，实际 ' + JSON.stringify(marks ? marks.pages : null));
  // 全书 120 页文本层此刻尚未建完：标记不等 mb-anno-text-ready 就先落地
  exp(st.textReady === false && readyNow === false,
    'A6：标记应在全书文本层建完前就出现（未收到 mb-anno-text-ready），实际 ' + JSON.stringify({ textReady: st.textReady, viewerReady: readyNow }));

  // 5) sessionForDoc 兼容：副本 URL（带 mbKey）应接上旧会话（最近更新）
  const sfd = JSON.parse(await host('window.electronAPI.agentSessionForDoc({ url: ' + JSON.stringify(libUrl) + ', docTitle: "diag-qa-dockey" }).then((r) => JSON.stringify(r))'));
  result.sessionForDoc = sfd;
  exp(sfd && sfd.ok && sfd.sessionId === SESSION_NEW && sfd.created === false && sfd.docKey === origDocKey,
    'C：agentSessionForDoc 应按原 docKey 命中最近会话（新口径会话），实际 ' + JSON.stringify(sfd));

  // 6) 普通本地 PDF（无 mbKey）：docKey 仍是 file:// 原路径
  const plainKey = await host('window.MbLocalDocUI.docKeyOf(' + JSON.stringify(plainUrl) + ')');
  const plainMarkers = JSON.parse(await host('window.electronAPI.agentQaMarkers(' + JSON.stringify(plainKey) + ').then((r) => JSON.stringify({ ok: r.ok, n: (r.markers || []).length, docKey: r.docKey }))'));
  result.plainPdf = { docKey: plainKey, markers: plainMarkers };
  exp(plainKey === origDocKey, 'D1：普通 PDF 的 docKey 应为 file:// 原路径，实际 ' + plainKey);
  exp(plainMarkers.ok && plainMarkers.n === 2, 'D2：直接打开原文件也应命中两条会话的标记，实际 ' + JSON.stringify(plainMarkers));

  result.pass = result.fails.length === 0 && result.errors.length === 0;
  save();
  if (result.pass) console.log('全部通过：文档库副本 docKey 归一化 / 旧会话兼容 / 问答标记不等全书文本层就绪即落地。');
  else console.log('失败：\n' + result.fails.concat(result.errors).join('\n'));
  finish(result.pass ? 0 : 1);
});
