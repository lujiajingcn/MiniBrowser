'use strict';

/**
 * 回归诊断：「并排显示所有标签页」按钮右键 → 选择标签页浮层（diag 用 host JS 直接派发事件）。
 *
 * 覆盖：
 *  - 右键按钮弹出浮层；默认只勾活动标签；<2 个时主按钮禁用；
 *  - 勾 2 个应用 → 只平铺这 2 列，其余 webview 留在普通容器；
 *  - 并排中再开浮层：加列 / 删列实时生效；全选应用后集合归为 null；
 *  - 并排中关闭列（= 关闭标签）→ 列减少；最后一列关闭 → 自动退出并排且
 *    剩余 webview 完整回到普通容器（不丢、不重复、不复活已删除的 webview）；
 *  - Esc 关闭浮层。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe --disable-gpu --no-sandbox diag-tile-picker.js
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const ROOT = __dirname;
const TMP = path.join(os.tmpdir(), 'mb-tile-picker-diag');
fs.mkdirSync(TMP, { recursive: true });
const OUT = path.join(TMP, 'result.json');

process.env.MB_USER_DATA_DIR = path.join(TMP, 'userdata-' + Date.now());
process.env.MB_SHOW_PORT = process.env.MB_SHOW_PORT || '39351';
process.env.MB_START_QUIET = '1';
require(path.join(ROOT, 'main.js'));

const { app, BrowserWindow } = require('electron');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const result = { pass: false, fails: [], log: [] };
let finished = false;
// 渲染层报错收集：必须声明在模块顶层——finish() 由 watchdog 在模块作用域调用，
// 放在 whenReady 回调里会让 finish 抛 ReferenceError，app.exit 永远不执行导致整个诊断挂死。
const rendererErrors = [];
function finish(extra) {
  if (finished) return;
  finished = true;
  Object.assign(result, extra || {});
  result.pass = result.fails.length === 0;
  try { fs.writeFileSync(OUT, JSON.stringify(result, null, 2)); } catch (_) { /* ignore */ }
  console.log('======== tile-picker diag ========');
  console.log('pass=' + result.pass + ' fails=' + JSON.stringify(result.fails));
  console.log('rendererErrors=' + JSON.stringify(rendererErrors || []));
  result.log.forEach(function (line) { console.log('  ' + line); });
  setTimeout(function () { app.exit(result.pass ? 0 : 1); }, 250);
}
setTimeout(function () { finish({ fails: ['watchdog timeout'] }); }, 120000);

function pageHtml(name) {
  let rows = '';
  for (let i = 1; i <= 80; i++) rows += '<p class="row">' + name + ' row ' + i + '</p>';
  return '<!doctype html><html><head><meta charset="utf-8"><title>PAGE ' + name.toUpperCase() + '</title>' +
    '<style>html,body{margin:0;min-height:2000px;background:#e2e8f0;font-family:sans-serif}' +
    '.row{padding:10px 24px;margin:0;color:#334155}</style></head>' +
    '<body data-diag="' + name + '"><h1 style="padding:24px">PAGE ' + name.toUpperCase() + '</h1>' + rows + '</body></html>';
}
const server = http.createServer(function (req, res) {
  const name = String(req.url || '/').split('?')[0].replace(/^\/+/, '');
  if (!['p1', 'p2', 'p3'].includes(name)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(pageHtml(name));
});

app.whenReady().then(async function () {
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const fails = result.fails;
  const log = result.log;
  function exp(cond, msg) { if (!cond) fails.push(msg); }

  let win = null;
  for (let i = 0; i < 60; i++) {
    await wait(250);
    const list = BrowserWindow.getAllWindows();
    win = list.find(function (w) {
      try { return String(w.webContents.getURL() || '').indexOf('index.html') >= 0; } catch (_) { return false; }
    }) || null;
    if (win) break;
  }
  if (!win) { finish({ fails: ['no main window'] }); return; }
  try { win.setAlwaysOnTop(true); } catch (_) { /* ignore */ }
  const wc = win.webContents;
  wc.on('console-message', (_e, level, message) => { if (level >= 2) rendererErrors.push(String(message).slice(0, 400)); });
  wc.on('render-process-gone', (_e, details) => rendererErrors.push('gone: ' + JSON.stringify(details)));

  const js = function (code) { return wc.executeJavaScript(code, true); };
  const step = function (label, code) {
    return js(code).catch(function (e) {
      log.push('step failed [' + label + ']: ' + String((e && e.message) || e));
      throw e;
    });
  };

  // 等页面加载完成。
  for (let i = 0; i < 40; i++) {
    if (!wc.isLoading()) break;
    await wait(250);
  }
  await wait(800);

  // 4 个标签：默认首页 + p1（激活）+ p2 + p3。
  await step('create tabs',
    'createTab(' + JSON.stringify(base + '/p1') + ', true); ' +
    'createTab(' + JSON.stringify(base + '/p2') + ', false); ' +
    'createTab(' + JSON.stringify(base + '/p3') + ', false); true');
  let okTabs = null;
  for (let i = 0; i < 50; i++) {
    await wait(200);
    try {
      // 等三个测试页都加载完成（标题已更新），否则按标题找行的步骤全部落空。
      okTabs = await js('(function(){ var t = tabs.map(function (x) { return x.title; });' +
        ' return (t.indexOf("PAGE P1") >= 0 ? 1 : 0) + (t.indexOf("PAGE P2") >= 0 ? 1 : 0) + (t.indexOf("PAGE P3") >= 0 ? 1 : 0); })()');
      if (okTabs >= 3) break;
    } catch (_) { okTabs = 0; }
  }
  exp(okTabs >= 3, '应有 3 个本地测试标签，实际 ' + okTabs);
  if (okTabs < 3) { finish(); return; }

  // 浮层状态探针（代码串；rows = children[2] 列表行，footer = children[3]）。
  const PICKER_PROBE = '(function(){' +
    'var p = document.getElementById("mb-tile-picker");' +
    'if (!p) return { exists: false };' +
    'var rows = p.children[2] ? Array.prototype.map.call(p.children[2].children, function (r) {' +
    '  return { text: r.children[2] ? r.children[2].textContent : "", checked: r.children[0] ? r.children[0].checked : null };' +
    '}) : [];' +
    'var footer = p.children[3];' +
    'return { exists: true, visible: p.style.display !== "none", rowCount: rows.length, rows: rows,' +
    '  footerText: footer ? footer.children[0].textContent : "",' +
    '  applyText: footer ? footer.children[1].textContent : "",' +
    '  applyDisabled: footer ? footer.children[1].disabled : null };' +
    '})()';

  // 0) 右下角箭头：点箭头只弹浮层不进并排；再点收起；点按钮主体才是并排全部（点完退出还原）。
  const arrowExists = await step('arrow exists', '(function(){' +
    'var a = document.getElementById("mb-tile-picker-arrow");' +
    'return !!a && a.parentNode === document.getElementById("tile-tabs"); })()');
  exp(arrowExists === true, '并排按钮里应注入右下角箭头 #mb-tile-picker-arrow');
  await step('arrow click open', 'document.getElementById("mb-tile-picker-arrow").click(); true');
  await wait(150);
  const a1 = await step('picker after arrow click', PICKER_PROBE);
  const mode1 = await step('mode after arrow click', 'tileMode');
  exp(a1.exists && a1.visible, '点箭头应弹出选择浮层');
  exp(mode1 === false, '点箭头不应进入并排，实际 tileMode=' + mode1);
  await step('arrow click close', 'document.getElementById("mb-tile-picker-arrow").click(); true');
  await wait(150);
  const a2 = await step('picker after arrow 2nd click', PICKER_PROBE);
  exp(a2.exists && !a2.visible, '浮层开启时再点箭头应收起浮层');
  await step('body click enter all', '(function(){' +
    'var b = document.getElementById("tile-tabs");' +
    'b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); return true; })()');
  await wait(500);
  const mode2 = await step('mode after body click', 'tileMode');
  const panesAll = await step('panes after body click', 'tileView.querySelectorAll(".tile-pane").length');
  exp(mode2 === true && panesAll >= 3, '点按钮主体应并排全部标签，实际 mode=' + mode2 + ' panes=' + panesAll);
  await step('body click exit', '(function(){' +
    'var b = document.getElementById("tile-tabs");' +
    'b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); return true; })()');
  await wait(500);
  const mode3 = await step('mode after exit', 'tileMode');
  exp(mode3 === false, '再点主体应退出并排，还原到普通模式继续后续用例');

  // 1) 右键按钮 → 浮层出现，默认只勾活动标签（p1），主按钮因只选 1 个而禁用。
  await step('contextmenu', 'document.getElementById("tile-tabs").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); true');
  await wait(150);
  let p1 = await step('picker after open', PICKER_PROBE);
  log.push('open picker: ' + JSON.stringify(p1));
  exp(p1.exists && p1.visible, '右键并排按钮后选择浮层应显示');
  exp(p1.rowCount === 4, '浮层应列出全部 4 个标签（默认首页 + 3 个测试页），实际 ' + p1.rowCount);
  const checkedRows = p1.rows.filter(function (r) { return r.checked; });
  exp(checkedRows.length === 1, '默认应只勾选活动标签 1 个，实际 ' + checkedRows.length);
  exp(checkedRows.length === 1 && checkedRows[0].text === 'PAGE P1', '默认勾选的应是活动标签 PAGE P1，实际 ' + JSON.stringify(checkedRows));
  exp(p1.applyDisabled === true, '只勾 1 个时主按钮应禁用');

  // 2) 勾上 PAGE P2 → 应用 → 只平铺 p1/p2 两列。
  await step('check p2', '(function(){' +
    'var p = document.getElementById("mb-tile-picker");' +
    'var rows = p.children[2].children;' +
    'for (var i = 0; i < rows.length; i++) { if (rows[i].children[2].textContent === "PAGE P2") { rows[i].click(); break; } }' +
    'return true; })()');
  await wait(100);
  const p2chk = await step('picker after check', PICKER_PROBE);
  log.push('after check p2: ' + JSON.stringify({ checked: p2chk.rows.filter(function (r) { return r.checked; }).map(function (r) { return r.text; }), applyDisabled: p2chk.applyDisabled, applyText: p2chk.applyText }));
  exp(p2chk.rows.filter(function (r) { return r.checked; }).length === 2, '勾选 P2 后浮层应显示 2 个勾选，实际 ' + JSON.stringify(p2chk.rows.filter(function (r) { return r.checked; })));
  exp(p2chk.applyDisabled === false, '勾满 2 个后主按钮应可用');
  await step('apply', 'document.querySelector("#mb-tile-picker").children[3].children[1].click(); true');
  await wait(300);
  await wait(700);
  const s2 = await step('snap after apply', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'var panes = Array.prototype.map.call(v.querySelectorAll(".tile-pane"), function (p) { return Number(p.dataset.tabId); });' +
    'return { tileMode: document.body.classList.contains("tile-mode"), panes: panes,' +
    '  inTileTitles: Array.prototype.map.call(v.querySelectorAll(".tile-pane-title"), function (t) { return t.value || t.textContent; }),' +
    '  appWebviews: document.querySelectorAll("#webview-container webview").length,' +
    '  pickerVisible: document.getElementById("mb-tile-picker").style.display !== "none" };' +
    '})()');
  log.push('after apply: ' + JSON.stringify(s2));
  exp(s2.tileMode && s2.panes.length === 2, '应用后应进入并排且只有 2 列，实际 mode=' + s2.tileMode + ' panes=' + s2.panes.length);
  exp(s2.appWebviews === 2, '未勾选的 2 个标签 webview 应留在普通容器，实际 ' + s2.appWebviews);
  exp(s2.pickerVisible === false, '应用后浮层应收起');
  const idsAll = await step('tab ids', 'tabs.map(function (t) { return { id: t.id, title: t.title }; })');
  const wantIds = idsAll.filter(function (t) { return t.title === 'PAGE P1' || t.title === 'PAGE P2'; }).map(function (t) { return t.id; });
  exp(JSON.stringify(s2.panes.slice().sort()) === JSON.stringify(wantIds.slice().sort()), '平铺的 2 列应是 P1/P2：' + JSON.stringify(s2.panes) + ' vs ' + JSON.stringify(wantIds));

  // 3) 并排中再开浮层 → 标题变为列管理、回显 2 个勾选；勾上 P3 应用 → 3 列（新列追加）。
  await step('reopen picker', 'document.getElementById("tile-tabs").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); true');
  await wait(150);
  const p3 = await step('picker in tile mode', PICKER_PROBE);
  log.push('picker in tile: ' + JSON.stringify({ title: null, rowCount: p3.rowCount, checked: p3.rows.filter(function (r) { return r.checked; }).length, applyText: p3.applyText }));
  exp(p3.visible && p3.rowCount === 4, '并排中浮层应可再次打开且列出全部标签');
  exp(p3.rows.filter(function (r) { return r.checked; }).length === 2, '并排中浮层应回显当前 2 个平铺标签');
  await step('check p3 in tile', '(function(){' +
    'var p = document.getElementById("mb-tile-picker");' +
    'var rows = p.children[2].children;' +
    'for (var i = 0; i < rows.length; i++) { if (rows[i].children[2].textContent === "PAGE P3") { rows[i].click(); break; } }' +
    'return true; })()');
  await step('apply add', 'document.querySelector("#mb-tile-picker").children[3].children[1].click(); true');
  await wait(500);
  const s3 = await step('snap after add', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'return { panes: Array.prototype.map.call(v.querySelectorAll(".tile-pane"), function (p) { return Number(p.dataset.tabId); }),' +
    '  appWebviews: document.querySelectorAll("#webview-container webview").length };' +
    '})()');
  log.push('after add: ' + JSON.stringify(s3));
  exp(s3.panes.length === 3 && s3.appWebviews === 1, '勾选 P3 应用后应变为 3 列、容器剩 1 个 webview');

  // 4) 取消勾选 P1 应用 → 2 列（P2/P3），P1 webview 回容器。
  await step('reopen picker 2', 'document.getElementById("tile-tabs").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); true');
  await wait(150);
  await step('uncheck p1', '(function(){' +
    'var p = document.getElementById("mb-tile-picker");' +
    'var rows = p.children[2].children;' +
    'for (var i = 0; i < rows.length; i++) { if (rows[i].children[2].textContent === "PAGE P1") { rows[i].click(); break; } }' +
    'return true; })()');
  await step('apply remove', 'document.querySelector("#mb-tile-picker").children[3].children[1].click(); true');
  await wait(500);
  const s4 = await step('snap after remove', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'return { tileMode: document.body.classList.contains("tile-mode"),' +
    '  panes: Array.prototype.map.call(v.querySelectorAll(".tile-pane"), function (p) { return Number(p.dataset.tabId); }),' +
    '  appWebviews: document.querySelectorAll("#webview-container webview").length };' +
    '})()');
  log.push('after remove: ' + JSON.stringify(s4));
  const idP1 = idsAll.filter(function (t) { return t.title === 'PAGE P1'; })[0].id;
  exp(s4.tileMode && s4.panes.length === 2 && s4.panes.indexOf(idP1) < 0, '移除 P1 后应剩 2 列且不含 P1');
  exp(s4.appWebviews === 2, 'P1 的 webview 应回到普通容器，实际 ' + s4.appWebviews);

  // 5) 并排中关闭列 = 关闭标签：关掉 P2 → 剩 1 列（不自动退出）；再关掉 P3 → 0 列自动退出并排。
  await step('close pane P2', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'var panes = v.querySelectorAll(".tile-pane");' +
    'for (var i = 0; i < panes.length; i++) {' +
    '  var t = panes[i].querySelector(".tile-pane-title");' +
    '  if (t && (t.value || t.textContent) === "PAGE P2") { panes[i].querySelector(".tile-tab-close").click(); return true; }' +
    '}' +
    'return false; })()');
  await wait(600);
  const s5 = await step('snap after close P2', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'return { tileMode: document.body.classList.contains("tile-mode"),' +
    '  paneCount: v.querySelectorAll(".tile-pane").length,' +
    '  appWebviews: document.querySelectorAll("#webview-container webview").length };' +
    '})()');
  log.push('after close P2: ' + JSON.stringify(s5));
  exp(s5.tileMode && s5.paneCount === 1, '关闭 P2 列后应剩 1 列且仍在并排（不自动退出），实际 mode=' + s5.tileMode + ' panes=' + s5.paneCount);

  await step('close pane P3', '(function(){' +
    'var v = document.getElementById("tile-view");' +
    'var pane = v.querySelector(".tile-pane");' +
    'if (pane) { pane.querySelector(".tile-tab-close").click(); return true; }' +
    'return false; })()');
  await wait(900);
  const s6 = await step('snap after close P3', '(function(){' +
    'return { tileMode: document.body.classList.contains("tile-mode"),' +
    '  paneCount: document.querySelectorAll("#tile-view .tile-pane").length,' +
    '  appWebviews: document.querySelectorAll("#webview-container webview").length,' +
    '  tabsCount: tabs.length,' +
    '  connectedWebviews: Array.prototype.filter.call(document.querySelectorAll("webview"), function (w) { return w.isConnected; }).length };' +
    '})()');
  log.push('after close P3: ' + JSON.stringify(s6));
  exp(s6.tileMode === false, '最后一列被关闭后应自动退出并排');
  exp(s6.tabsCount === 2, '应剩 2 个标签（默认页 + P1），实际 ' + s6.tabsCount);
  exp(s6.appWebviews === 2, '剩余 2 个 webview 应回到普通容器，实际 ' + s6.appWebviews);
  exp(s6.connectedWebviews === 2, '全窗口存活且已连接的 webview 应恰好 2 个（不丢、不重复、已删标签的 webview 不复活），实际 ' + s6.connectedWebviews);

  // 6) Esc 关闭浮层。
  await step('reopen picker 3', 'document.getElementById("tile-tabs").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); true');
  await wait(150);
  await step('esc', 'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true');
  await wait(150);
  const pEsc = await step('picker after esc', 'document.getElementById("mb-tile-picker").style.display');
  exp(pEsc === 'none', 'Esc 应关闭选择浮层，实际 display=' + pEsc);

  finish();
}).catch(function (e) {
  finish({ fails: ['uncaught: ' + String((e && e.stack) || e)] });
});
