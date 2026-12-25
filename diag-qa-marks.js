'use strict';
/**
 * 诊断：智能体问答「文档内常驻标记」（二期）——点原文高亮反查问答。
 *
 * 覆盖：
 *  1. 会话里带原文锚点的用户提问 → 主进程 mb-agent-qa-markers → 宿主下发 guest，
 *     正文对应位置出现 .mb-qa-mark（含页码/标题/提问摘要），偏移写坏时靠前后文兜底；
 *  2. 与文档标注共存：同一段文字叠着高亮标注 + 问答标记，互不清理、可反复重铺；
 *  3. 点问答标记 → guest 上报 mb-qa-click → 展开侧栏、打开对应会话、滚动到那条消息
 *     （含早于默认渲染窗口 200 条的旧消息，自动点「加载更早」）并短暂闪烁；
 *  4. 正在划词时点标记不当成点击（避免选词被误跳）；
 *  5. 删除会话后刷新，标记撤掉而标注仍在。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-qa-marks.js
 * 结果：%TEMP%/mb-qa-marks/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-qa-marks');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const PAGES = 10;
const PAGE_A = 7;
const PAGE_B = 8;
const SESSION_ID = 'sess-1798200000000-abc123';
const ANNO_ID = 'anno-coexist';

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_SESSIONS_DIR = path.join(OUT_DIR, 'sessions');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const L = (arr) => arr.join('\n');

const result = {
  at: new Date().toISOString(),
  viewerReady: false,
  qaUiReady: false,
  anchors: null,
  annotation: null,
  markers: null,
  coexist: null,
  clickOlder: null,
  selectionGuard: null,
  clickRecent: null,
  cleared: null,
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
setTimeout(() => { result.errors.push('watchdog'); finish(1); }, 170000);

let win = null;
const host = (code) => win.webContents.executeJavaScript(code);

/** 轮询宿主页面直到表达式返回真值；返回该值（超时返回 null）。 */
async function waitHost(expr, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await host(expr);
      if (v) return v;
    } catch (_) { /* page still loading */ }
    await sleep(120);
  }
  return null;
}

function findGuest() {
  const list = require('electron').webContents.getAllWebContents()
    .filter((wc) => wc.getType() === 'webview');
  return list.find((wc) => {
    try { return /^mb-view:\/\/pdf\//i.test(wc.getURL() || ''); } catch (_) { return false; }
  }) || null;
}

async function waitGuest(guest, js, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await guest.executeJavaScript(js);
      if (v) return v;
    } catch (_) { /* guest loading */ }
    await sleep(120);
  }
  return null;
}

/** 选中某页含 marker 的文本层 span → 触发 mouseup → 读回 host 收到的选区锚点。 */
async function captureAnchor(guest, pageNo, marker) {
  await guest.executeJavaScript('window.__mbPdfViewer.goToPage(' + pageNo + '); true');
  await sleep(700);
  await guest.executeJavaScript('window.scrollTo(0, 0); true');
  await sleep(250);
  await host('window.__diagSel = null; true');
  const info = await guest.executeJavaScript(L([
    '(function () {',
    '  const page = document.querySelector(\'.page[data-page-number="' + pageNo + '"]\');',
    '  if (!page) return { error: "no page" };',
    '  const spans = Array.prototype.slice.call(page.querySelectorAll(".textLayer span"))',
    '    .filter((s) => (s.textContent || "").trim().length >= 4);',
    '  if (!spans.length) return { error: "no spans" };',
    '  const span = spans.find((s) => (s.textContent || "").indexOf(' + JSON.stringify(marker) + ') >= 0)',
    '    || spans[Math.min(1, spans.length - 1)];',
    '  const r = document.createRange();',
    '  r.selectNodeContents(span);',
    '  const sel = window.getSelection();',
    '  sel.removeAllRanges(); sel.addRange(r);',
    '  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 200, clientY: 200 }));',
    '  return { text: r.toString(), hasMarker: (r.toString() || "").indexOf(' + JSON.stringify(marker) + ') >= 0 };',
    '})()'
  ]));
  await sleep(600);
  const sel = await host('window.__diagSel || null');
  // 清掉选区与浮动工具条：后续标记点击要求「非划词态」
  await guest.executeJavaScript('try { window.getSelection().removeAllRanges(); } catch (e) {} true');
  await host('(() => { const t = document.querySelector("#mb-anno-toolbar"); if (t) t.classList.add("hidden"); return true; })()');
  return { anchor: sel && sel.anchor ? sel.anchor : null, info: info || null };
}

function markerAnchor(a, brokenOffsets) {
  return {
    docKey: result.docKey || '',
    docTitle: 'diag-qa',
    page: Number(a.page) || 0,
    start: brokenOffsets ? Number(a.start) + 999999 : Number(a.start),
    end: brokenOffsets ? Number(a.end) + 999999 : Number(a.end),
    prefix: String(a.prefix || ''),
    suffix: String(a.suffix || ''),
    scrollY: Number(a.scrollY) || 0,
    heading: String(a.heading || ''),
    text: String(a.text || '')
  };
}

/** 造会话：index 0 的锚点提问排在最前（默认渲染窗口之外），index 202 是第二条锚点提问。 */
function buildSession(anchorA, anchorB, docKey) {
  const msgs = [];
  msgs.push({
    role: 'user',
    content: '第一个问题：这段讲了什么？',
    displayText: '第一个问题：这段讲了什么？',
    at: 1798200000001,
    anchor: Object.assign(markerAnchor(anchorA, false), { docKey })
  });
  msgs.push({ role: 'assistant', content: '回答一', at: 1798200000002 });
  for (let i = 2; i < 202; i++) {
    const user = i % 2 === 0;
    msgs.push(user
      ? { role: 'user', content: '填充问题 ' + i, displayText: '填充问题 ' + i, at: 1798200000100 + i }
      : { role: 'assistant', content: '填充回答 ' + i, at: 1798200000100 + i });
  }
  msgs.push({
    role: 'user',
    content: '第二个问题：这里是什么意思？',
    displayText: '第二个问题：这里是什么意思？',
    at: 1798200000500,
    // 故意写坏偏移：验证问答标记靠原文 + 前后文重定位（与「定位原文」同一兜底）
    anchor: Object.assign(markerAnchor(anchorB, true), { docKey })
  });
  msgs.push({ role: 'assistant', content: '回答二', at: 1798200000501 });
  return {
    id: SESSION_ID,
    title: 'diag 问答标记',
    titleSource: 'manual',
    source: 'apikey',
    sourceUrl: '',
    sourceTitle: '',
    sourceHost: '',
    sourceScanned: true,
    createdAt: 1798200000000,
    updatedAt: 1798200000501,
    docKey,
    docTitle: 'diag-qa',
    messages: msgs
  };
}

app.whenReady().then(async () => {
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);
  // 真实主进程链路：mb-agent-qa-markers / mb-agent-session-load / sessions-list 等都由此注册
  require('./agent-core.js').setupAgent();
  try { require('./annotations.js').setupAnnotations(); } catch (_) { /* 写回/导出非必需 */ }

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

  // 造多页 PDF：每页正文带唯一标记词，便于验证标记落在正确的页
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    ['<html><body>'].concat(Array.from({ length: PAGES }, (_, i) =>
      '<h1>第' + (i + 1) + '章 定位测试</h1>' +
      '<p style="font-size:20px">第' + (i + 1) + '章的正文内容 TARGETMARK' + (i + 1) +
      ' 用于验证问答标记能否关联回原文位置。</p>' +
      (i < PAGES - 1 ? '<div style="page-break-before:always"></div>' : '')
    )).concat(['</body></html>']).join('')
  ));
  const pdfPath = path.join(OUT_DIR, 'qa-marks.pdf');
  fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
  maker.destroy();

  const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
  const docKey = PDFURL.docKeyOf(viewerUrl);
  result.docKey = docKey;

  await win.loadFile(path.join(ROOT, 'index.html'));
  await sleep(1200);
  await host('(() => { try { localStorage.setItem("mb_last_reading_doc", ' +
    JSON.stringify(JSON.stringify({ url: viewerUrl, title: 'diag-qa' })) + '); } catch (e) {} return true; })()');
  win.webContents.reload();
  await new Promise((resolve) => {
    let done = false;
    const fn = () => { if (done) return; done = true; resolve(); };
    win.webContents.once('did-finish-load', fn);
    setTimeout(fn, 8000);
  });
  // 隐藏窗口里 rAF/平滑滚动会暂停：透明且不抢焦点地显示（同 diag-qa-locate）
  try { win.setOpacity(0); win.showInactive(); } catch (_) { /* ignore */ }
  await sleep(600);

  // 1) 等阅读器与文本层就绪、等问答标记 UI 注入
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
        '  const p7 = document.querySelectorAll(\'.page[data-page-number="' + PAGE_A + '"] .textLayer span\').length;',
        '  const p8 = document.querySelectorAll(\'.page[data-page-number="' + PAGE_B + '"] .textLayer span\').length;',
        '  return { ready: !!(s && s.ready), p7, p8 };',
        '})()'
      ]));
      if (st && st.ready && st.p7 > 0 && st.p8 > 0) { result.viewerReady = true; break; }
    } catch (_) { /* loading */ }
  }
  if (!result.viewerReady) {
    result.errors.push('PDF 阅读器/文本层未就绪');
    finish(1);
    return;
  }
  result.qaUiReady = !!(await waitHost(
    'typeof window.mbQaMarks === "object" && typeof window.mbAnnotations === "object" && typeof window.mbAgentOpenMessage === "function"',
    8000
  ));
  if (!result.qaUiReady) {
    result.errors.push('问答标记 UI 未注入（qa-mark-ui.js）');
    finish(1);
    return;
  }

  // 宿主监听 guest 的选区锚点上报
  await host(L([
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

  // 2) 在目标页选中文字，拿到真实选区锚点（页 7 / 页 8）
  const capA = await captureAnchor(guest, PAGE_A, 'TARGETMARK' + PAGE_A);
  const capB = await captureAnchor(guest, PAGE_B, 'TARGETMARK' + PAGE_B);
  const anchorA = capA.anchor;
  const anchorB = capB.anchor;
  result.anchors = {
    a: anchorA ? { page: anchorA.page, start: anchorA.start, end: anchorA.end, text: String(anchorA.text || '').slice(0, 50), hasPrefix: !!(anchorA.prefix && anchorA.suffix) } : null,
    b: anchorB ? { page: anchorB.page, start: anchorB.start, end: anchorB.end, text: String(anchorB.text || '').slice(0, 50) } : null
  };
  if (!anchorA || !anchorB) {
    result.errors.push('未捕获到选区锚点：' + JSON.stringify({ a: capA.info, b: capB.info }));
    finish(1);
    return;
  }

  // 3) 先给 A 锚点存一条普通高亮标注（与问答标记叠在同一段文字上）
  const ANNO = require('./annotations.js');
  const annoSaved = ANNO.saveAnnotation(docKey, 'diag-qa', {
    id: ANNO_ID,
    type: 'highlight',
    text: String(anchorA.text || ''),
    note: '',
    color: 'yellow',
    anchor: {
      start: anchorA.start, end: anchorA.end,
      prefix: anchorA.prefix || '', suffix: anchorA.suffix || '',
      scrollY: anchorA.scrollY || 0, heading: anchorA.heading || ''
    }
  });
  await host('window.mbAnnotations.refresh()');
  const annoReady = await waitGuest(
    guest,
    'document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\').length > 0',
    5000
  );
  result.annotation = { saved: !!(annoSaved && annoSaved.ok), rendered: !!annoReady };

  // 4) 落盘会话并通知刷新 → 文档里出现两处问答标记
  const session = buildSession(anchorA, anchorB, docKey);
  fs.mkdirSync(process.env.MB_SESSIONS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.MB_SESSIONS_DIR, SESSION_ID + '.json'),
    JSON.stringify(session, null, 2),
    'utf8'
  );
  await host('(() => { window.dispatchEvent(new CustomEvent("mb-qa-markers-changed")); return true; })()');
  const markersLoaded = await waitHost('window.mbQaMarks.getMarkers().length === 2', 6000);
  const guestApplied = await waitGuest(
    guest,
    'document.querySelectorAll(".mb-qa-mark[data-qa-mark]").length >= 2 ? Array.from(new Set(Array.from(document.querySelectorAll(".mb-qa-mark[data-qa-mark]")).map((s) => s.getAttribute("data-qa-mark")))).length : 0',
    6000
  );
  const hostMarkers = await host(L([
    '(() => window.mbQaMarks.getMarkers().map((m) => ({ key: m.key, sessionId: m.sessionId,',
    '  index: m.index, question: m.question, page: m.anchor && m.anchor.page,',
    '  start: m.anchor && m.anchor.start, end: m.anchor && m.anchor.end })))()'
  ]));
  const guestMarks = await guest.executeJavaScript(L([
    '(function () {',
    '  const spans = Array.prototype.slice.call(document.querySelectorAll(".mb-qa-mark[data-qa-mark]"));',
    '  const keys = Array.from(new Set(spans.map((s) => s.getAttribute("data-qa-mark") || "")));',
    '  return keys.map((k) => {',
    '    const ss = spans.filter((s) => s.getAttribute("data-qa-mark") === k);',
    '    const first = ss[0];',
    '    const pageEl = first && first.closest ? first.closest(".page[data-page-number]") : null;',
    '    return { key: k, text: ss.map((s) => s.textContent).join(""),',
    '      session: first ? first.getAttribute("data-qa-session") : "",',
    '      index: first ? Number(first.getAttribute("data-qa-index")) : -1,',
    '      page: pageEl ? Number(pageEl.getAttribute("data-page-number")) : 0,',
    '      title: first ? String(first.title || "") : "",',
    '      insideAnno: !!(first && first.closest && first.closest("[data-anno-id]")) };',
    '  });',
    '})()'
  ]));
  result.markers = {
    loaded: !!markersLoaded,
    applied: !!guestApplied,
    host: hostMarkers,
    guest: guestMarks
  };

  // 5) 共存：重铺一次标注后问答标记仍在；重铺标记前标注仍能保留
  await host('window.mbAnnotations.refresh()');
  await sleep(500);
  const coexist = await guest.executeJavaScript(L([
    '(function () {',
    '  const anno = Array.prototype.slice.call(document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\'));',
    '  const marks = Array.prototype.slice.call(document.querySelectorAll(".mb-qa-mark[data-qa-mark]"));',
    '  const markKeys = Array.from(new Set(marks.map((s) => s.getAttribute("data-qa-mark"))));',
    '  return { annoCount: anno.length, annoText: anno.map((e) => e.textContent).join(""),',
    '    marks: marks.length, markKeys: markKeys.length,',
    '    annoHasQa: anno.some((e) => !!e.querySelector(".mb-qa-mark")) };',
    '})()'
  ]));
  // 再触发一次标记重铺（先清后铺），标注应保持
  await host('(() => { window.dispatchEvent(new CustomEvent("mb-qa-markers-changed")); return true; })()');
  await sleep(500);
  const afterReapply = await guest.executeJavaScript(L([
    '(function () {',
    '  return {',
    '    anno: document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\').length,',
    '    marks: Array.from(new Set(Array.from(document.querySelectorAll(".mb-qa-mark[data-qa-mark]")).map((s) => s.getAttribute("data-qa-mark")))).length,',
    '    annoText: Array.prototype.slice.call(document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\')).map((e) => e.textContent).join("")',
    '  };',
    '})()'
  ]));
  result.coexist = { afterAnnoRefresh: coexist, afterMarkRefresh: afterReapply };

  const keyA = (hostMarkers || []).find((m) => m.index === 0) ? (hostMarkers.find((m) => m.index === 0)).key : '';
  const keyB = (hostMarkers || []).find((m) => m.index === 202) ? (hostMarkers.find((m) => m.index === 202)).key : '';

  // 6) 收起侧栏后点「旧消息」标记 A（index 0，在默认最近 200 条之外）
  await host('window.mbSidebar && window.mbSidebar.setCollapsed(true)');
  await sleep(600);
  await host(L([
    '(() => {',
    '  if (!window.__diagOpenPatched) {',
    '    window.__diagOpenPatched = true;',
    '    window.__diagOpenCalls = 0;',
    '    const orig = window.mbAgentOpenMessage;',
    '    window.mbAgentOpenMessage = function () {',
    '      window.__diagOpenCalls++;',
    '      return orig.apply(this, arguments);',
    '    };',
    '  }',
    '  return true;',
    '})()'
  ]));
  result.clickOlder = { beforeCollapsed: await host('document.body.classList.contains("sidebar-collapsed")') };
  const clickA = await guest.executeJavaScript(L([
    '(function () {',
    '  try { window.getSelection().removeAllRanges(); } catch (e) {}',
    '  const s = document.querySelector(\'.mb-qa-mark[data-qa-mark="' + String(keyA).replace(/"/g, '\\"') + '"]\');',
    '  if (!s) return { clicked: false };',
    '  s.click();',
    '  return { clicked: true, flashed: s.classList.contains("mb-qa-flash") };',
    '})()'
  ]));
  const flashA = await waitHost(L([
    '(() => {',
    '  const f = document.querySelector(".ag-msg.ag-msg-flash");',
    '  if (!f) return null;',
    '  const t = document.querySelector(\'.ag-msg[data-msg-index="0"]\');',
    '  return {',
    '    flashIdx: Number(f.getAttribute("data-msg-index")),',
    '    flashCount: document.querySelectorAll(".ag-msg.ag-msg-flash").length,',
    '    text: t ? String((t.querySelector(".ag-msg-body") || {}).textContent || "").slice(0, 40) : "",',
    '    msgCount: document.querySelectorAll(".ag-msg[data-msg-index]").length,',
    '    expanded: !document.body.classList.contains("sidebar-collapsed"),',
    '    currentSessionMsgs: document.querySelectorAll(".ag-msg").length,',
    '    openCalls: window.__diagOpenCalls || 0,',
    '    dupes: (() => {',
    '      const cnt = {};',
    '      document.querySelectorAll(".ag-msg[data-msg-index]").forEach((n) => {',
    '        const k = n.getAttribute("data-msg-index");',
    '        cnt[k] = (cnt[k] || 0) + 1;',
    '      });',
    '      const keys = Object.keys(cnt);',
    '      return { distinct: keys.length, max: keys.reduce((mx, k) => Math.max(mx, cnt[k]), 0), sample: keys.slice(0, 4).map((k) => k + "x" + cnt[k]) };',
    '    })()',
    '  };',
    '})()'
  ]), 8000);
  Object.assign(result.clickOlder, { click: clickA, flash: flashA });

  // 等闪烁结束
  await sleep(1900);
  const afterFlash = await host('document.querySelectorAll(".ag-msg.ag-msg-flash").length');
  result.clickOlder.flashCleared = afterFlash === 0;

  // 7) 划词中点击标记不当成点击
  const guard = await guest.executeJavaScript(L([
    '(function () {',
    '  const s = document.querySelector(\'.mb-qa-mark[data-qa-mark="' + String(keyB).replace(/"/g, '\\"') + '"]\');',
    '  if (!s) return { error: "no marker B" };',
    '  const r = document.createRange();',
    '  r.selectNodeContents(s);',
    '  const sel = window.getSelection();',
    '  sel.removeAllRanges(); sel.addRange(r);',
    '  s.click();',
    '  return { clicked: true, selectedLen: String(sel.toString() || "").length };',
    '})()'
  ]));
  await sleep(700);
  const guardAfter = await host(L([
    '(() => ({ flash: document.querySelectorAll(".ag-msg.ag-msg-flash").length,',
    '  visibleMsgs: document.querySelectorAll(".ag-msg[data-msg-index]").length }))()'
  ]));
  result.selectionGuard = { before: guard, after: guardAfter };
  await guest.executeJavaScript('try { window.getSelection().removeAllRanges(); } catch (e) {} true');
  await sleep(200);

  // 8) 点「近期消息」标记 B（index 202，当前渲染窗口内）
  const clickB = await guest.executeJavaScript(L([
    '(function () {',
    '  try { window.getSelection().removeAllRanges(); } catch (e) {}',
    '  const s = document.querySelector(\'.mb-qa-mark[data-qa-mark="' + String(keyB).replace(/"/g, '\\"') + '"]\');',
    '  if (!s) return { clicked: false };',
    '  s.click();',
    '  return { clicked: true, flashed: s.classList.contains("mb-qa-flash") };',
    '})()'
  ]));
  const flashB = await waitHost(L([
    '(() => {',
    '  const f = document.querySelector(".ag-msg.ag-msg-flash");',
    '  if (!f) return null;',
    '  const idx = Number(f.getAttribute("data-msg-index"));',
    '  const body = f.querySelector(".ag-msg-body");',
    '  return { flashIdx: idx, flashCount: document.querySelectorAll(".ag-msg.ag-msg-flash").length,',
    '    text: body ? String(body.textContent || "").slice(0, 40) : "" };',
    '})()'
  ]), 6000);
  result.clickRecent = { click: clickB, flash: flashB };

  // 9) 删除会话 → 刷新 → 标记撤掉、标注仍在
  await sleep(1900);
  const sessFile = path.join(process.env.MB_SESSIONS_DIR, SESSION_ID + '.json');
  try { fs.unlinkSync(sessFile); } catch (_) { /* ignore */ }
  await host('(() => { window.dispatchEvent(new CustomEvent("mb-qa-markers-changed")); return true; })()');
  await waitHost('window.mbQaMarks.getMarkers().length === 0', 5000);
  await sleep(600);
  result.cleared = await guest.executeJavaScript(L([
    '(function () {',
    '  return {',
    '    marks: document.querySelectorAll(".mb-qa-mark[data-qa-mark]").length,',
    '    anno: document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\').length,',
    '    annoText: Array.prototype.slice.call(document.querySelectorAll(\'[data-anno-id="' + ANNO_ID + '"]\')).map((e) => e.textContent).join("")',
    '  };',
    '})()'
  ]));

  // ---------- 断言 ----------
  const fails = [];
  const gA = (guestMarks || []).find((m) => m.index === 0);
  const gB = (guestMarks || []).find((m) => m.index === 202);
  if (!(anchorA.page === PAGE_A && anchorB.page === PAGE_B)) {
    fails.push('选区锚点页码不对（' + JSON.stringify(result.anchors) + '）');
  }
  if (!result.annotation.saved || !result.annotation.rendered) {
    fails.push('共存前提：普通标注未渲染成功');
  }
  if (!result.markers.loaded) fails.push('宿主未取到 2 条问答标记');
  if (!result.markers.applied) fails.push('guest 未渲染 2 条问答标记');
  if (!hostMarkers || hostMarkers.length !== 2) fails.push('主进程返回标记数量不是 2');
  if (!hostMarkers || !hostMarkers.some((m) => m.key === SESSION_ID + ':0' && m.page === PAGE_A && m.question.indexOf('第一个问题') === 0)) {
    fails.push('旧消息标记字段不对（' + JSON.stringify(hostMarkers && hostMarkers[0]) + '）');
  }
  if (!hostMarkers || !hostMarkers.some((m) => m.key === SESSION_ID + ':202' && m.page === PAGE_B && m.question.indexOf('第二个问题') === 0)) {
    fails.push('近期消息标记字段不对（' + JSON.stringify(hostMarkers && hostMarkers[1]) + '）');
  }
  if (!gA) fails.push('guest 缺少 index 0 的问答标记');
  else {
    if (gA.page !== PAGE_A) fails.push('A 标记页码不对：' + gA.page);
    if (gA.session !== SESSION_ID || gA.index !== 0) fails.push('A 标记会话/序号不对：' + JSON.stringify(gA));
    if (String(gA.title || '').indexOf('第一个问题') < 0) fails.push('A 标记 title 未带提问摘要');
    if (gA.text !== String(anchorA.text || '')) fails.push('A 标记文字与原文不一致');
    if (!gA.insideAnno) fails.push('A 标记未与标注共存叠加');
  }
  if (!gB) fails.push('guest 缺少 index 202 的问答标记（偏移写坏时未按前后文兜底）');
  else {
    if (gB.page !== PAGE_B) fails.push('B 标记页码不对：' + gB.page);
    if (gB.index !== 202) fails.push('B 标记序号不对：' + gB.index);
    if (String(gB.title || '').indexOf('第二个问题') < 0) fails.push('B 标记 title 未带提问摘要');
    if (gB.text !== String(anchorB.text || '')) fails.push('B 标记文字与原文不一致（兜底定位错位）');
  }
  if (!result.coexist || result.coexist.afterAnnoRefresh.annoCount < 1 ||
      result.coexist.afterAnnoRefresh.marks < 2 || result.coexist.afterAnnoRefresh.markKeys < 2) {
    fails.push('重铺标注后问答标记/标注丢失（' + JSON.stringify(result.coexist && result.coexist.afterAnnoRefresh) + '）');
  }
  if (result.coexist && result.coexist.afterAnnoRefresh.annoText !== String(anchorA.text || '')) {
    fails.push('重铺后标注文字变化：' + JSON.stringify(result.coexist.afterAnnoRefresh.annoText));
  }
  if (!result.coexist || result.coexist.afterMarkRefresh.anno < 1 || result.coexist.afterMarkRefresh.marks < 2) {
    fails.push('重铺问答标记后标注被清掉（' + JSON.stringify(result.coexist && result.coexist.afterMarkRefresh) + '）');
  }
  if (!result.clickOlder.beforeCollapsed) fails.push('测试前置失败：侧栏未先收起');
  if (!result.clickOlder.click || !result.clickOlder.click.clicked) fails.push('A 标记点击未生效');
  if (!result.clickOlder.click || !result.clickOlder.click.flashed) fails.push('A 标记点击后文档侧未闪烁');
  if (!flashA) fails.push('点旧消息标记后未见对应气泡闪烁（可能未自动加载更早消息）');
  else {
    if (flashA.flashIdx !== 0) fails.push('闪烁的不是 index 0 的消息：' + flashA.flashIdx);
    if (flashA.flashCount !== 1) fails.push('同时闪烁多条消息：' + flashA.flashCount);
    if (flashA.text.indexOf('第一个问题') < 0) fails.push('闪烁气泡不是对应提问：' + flashA.text);
    if (!flashA.expanded) fails.push('点标记后侧栏未展开');
    if (flashA.msgCount < 200) fails.push('自动加载更早消息未生效（当前 ' + flashA.msgCount + ' 条）');
    if (flashA.dupes && flashA.dupes.max > 1) {
      fails.push('加载更早消息出现重复气泡（' + JSON.stringify(flashA.dupes) + '）');
    }
  }
  if (!result.clickOlder.flashCleared) fails.push('消息闪烁未自动清除');
  if (!result.selectionGuard.before || !result.selectionGuard.before.clicked) fails.push('划词态点击测试未执行');
  if (result.selectionGuard.after && result.selectionGuard.after.flash !== 0) {
    fails.push('划词中点击标记仍触发了跳转');
  }
  if (!result.clickRecent.click || !result.clickRecent.click.clicked) fails.push('B 标记点击未生效');
  if (!flashB) fails.push('点近期消息标记后未见气泡闪烁');
  else {
    if (flashB.flashIdx !== 202) fails.push('闪烁的不是 index 202 的消息：' + flashB.flashIdx);
    if (flashB.flashCount !== 1) fails.push('近期标记点击同时闪烁多条：' + flashB.flashCount);
    if (flashB.text.indexOf('第二个问题') < 0) fails.push('近期标记对应气泡不对：' + flashB.text);
  }
  if (!result.cleared || result.cleared.marks !== 0) fails.push('删除会话后问答标记未清除');
  if (!result.cleared || result.cleared.anno < 1) fails.push('清除问答标记时误删了普通标注');
  if (result.cleared && result.cleared.annoText !== String(anchorA.text || '')) {
    fails.push('清除问答标记后标注文字变化：' + JSON.stringify(result.cleared.annoText));
  }

  result.fails = fails;
  result.pass = fails.length === 0;
  finish(result.pass ? 0 : 1);
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  result.pass = false;
  finish(1);
});
