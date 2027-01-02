'use strict';

/**
 * 回归诊断：工具栏「并排显示所有标签页」按钮、整高列布局、拖动分隔线调宽、列内导航/关闭/退出。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe --disable-gpu --no-sandbox diag-tile-view.js
 * 输出：控制台 pass/fails + TMP/result.json；并在 TMP/tile-view.png 保存一张截图。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const ROOT = __dirname;
const TMP = path.join(os.tmpdir(), 'mb-tile-view-diag');
fs.mkdirSync(TMP, { recursive: true });
const OUT = path.join(TMP, 'result.json');
const SHOT = path.join(TMP, 'tile-view.png');
const BEFORE_SHOT = path.join(TMP, 'toolbar-before.png');

process.env.MB_USER_DATA_DIR = path.join(TMP, 'userdata-' + Date.now());
process.env.MB_SHOW_PORT = process.env.MB_SHOW_PORT || '39347';
process.env.MB_START_QUIET = '1';
require(path.join(ROOT, 'main.js'));

const { app, BrowserWindow, screen } = require('electron');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const result = { pass: false, fails: [], log: [], screenshot: SHOT, beforeScreenshot: BEFORE_SHOT };
let finished = false;
function finish(extra) {
  if (finished) return;
  finished = true;
  Object.assign(result, extra || {});
  result.pass = result.fails.length === 0;
  try { fs.writeFileSync(OUT, JSON.stringify(result, null, 2)); } catch (_) { /* ignore */ }
  try {
    if (result.screenshot && fs.existsSync(result.screenshot)) {
      result.screenshotBytes = fs.statSync(result.screenshot).size;
    }
  } catch (_) { /* ignore */ }
  console.log('======== 并排显示所有标签页 验证 ========');
  console.log('pass=' + result.pass + ' fails=' + JSON.stringify(result.fails));
  result.log.forEach(function (line) { console.log('  ' + line); });
  if (extra && extra.snapshots) console.log('snapshots=' + JSON.stringify(extra.snapshots));
  setTimeout(function () { app.exit(result.pass ? 0 : 1); }, 250);
}
setTimeout(function () { finish({ fails: ['watchdog 超时'] }); }, 120000);

const PAGES = {
  one: { title: 'PAGE ONE', color: '#dbeafe' },
  two: { title: 'PAGE TWO', color: '#dcfce7' },
  three: { title: 'PAGE THREE', color: '#fef3c7' },
  four: { title: 'PAGE FOUR', color: '#fce7f3' }
};
function pageHtml(name) {
  const info = PAGES[name] || { title: 'PAGE UNKNOWN', color: '#eee' };
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + info.title + '</title>' +
    '<style>html,body{margin:0;min-height:3000px;background:' + info.color + ';font-family:sans-serif}' +
    'h1{padding:24px;margin:0;color:#111}p{padding:0 24px;color:#334155}</style></head>' +
    '<body data-diag="' + name + '"><h1>' + info.title + '</h1><p>tile view diagnostic fixture</p></body></html>';
}
const server = http.createServer(function (req, res) {
  const name = String(req.url || '/').split('?')[0].replace(/^\/+/, '');
  if (!PAGES[name]) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(pageHtml(name));
});

const SNAP_CODE = `(function(){
  var view = document.getElementById('tile-view');
  var viewR = view.getBoundingClientRect();
  var panes = Array.prototype.slice.call(view.querySelectorAll('.tile-pane'));
  var dividers = Array.prototype.slice.call(view.querySelectorAll('.tile-divider'));
  var paneData = panes.map(function(p){
    var r = p.getBoundingClientRect();
    var body = p.querySelector('.tile-pane-body');
    var wv = body.querySelector('webview');
    var wr = wv ? wv.getBoundingClientRect() : null;
    var chrome = p.querySelector('.tile-pane-chrome');
    var cr = chrome.getBoundingClientRect();
    return {
      id: Number(p.dataset.tabId),
      left: r.left, right: r.right, top: r.top, width: r.width, height: r.height,
      chromeHeight: cr.height, bodyHeight: body.getBoundingClientRect().height,
      active: p.classList.contains('active'),
      title: p.querySelector('.tile-pane-title').textContent,
      url: p.querySelector('.tile-pane-url').value,
      buttons: p.querySelectorAll('button').length,
      winButtons: p.querySelectorAll('.tile-win-btn').length,
      exitButtons: p.querySelectorAll('.tile-exit-btn').length,
      webview: wv ? { display: getComputedStyle(wv).display, width: wr.width, height: wr.height, top: wr.top, left: wr.left } : null
    };
  });
  var bookmarksEl = document.getElementById('bookmarks-bar');
  var bmR = bookmarksEl.getBoundingClientRect();
  var appMainEl = document.querySelector('.app-main');
  var amR = appMainEl.getBoundingClientRect();
  var tabBarEl = document.getElementById('tab-bar');
  var wvcEl = document.getElementById('webview-container');
  var toolbarEl = document.querySelector('.toolbar');
  return {
    innerW: window.innerWidth, innerH: window.innerHeight,
    tileMode: document.body.classList.contains('tile-mode'),
    resizing: document.body.classList.contains('tile-resizing'),
    viewDisplay: getComputedStyle(view).display,
    viewRect: { left: viewR.left, top: viewR.top, width: viewR.width, height: viewR.height, bottom: viewR.bottom },
    bookmarksRect: { left: bmR.left, top: bmR.top, width: bmR.width, height: bmR.height, bottom: bmR.bottom },
    appMainRect: { left: amR.left, top: amR.top, width: amR.width, height: amR.height },
    toolbarDisplay: getComputedStyle(toolbarEl).display,
    bookmarksDisplay: getComputedStyle(bookmarksEl).display,
    tabBarDisplay: getComputedStyle(tabBarEl).display,
    webviewContainerDisplay: getComputedStyle(wvcEl).display,
    sidebarDisplay: getComputedStyle(document.getElementById('sidebar')).display,
    appMainDisplay: getComputedStyle(appMainEl).display,
    paneCount: panes.length,
    dividerCount: dividers.length,
    panes: paneData,
    dividers: dividers.map(function(d){
      var r = d.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, index: d.dataset.index, role: d.getAttribute('role'), tabIndex: d.tabIndex, dragging: d.classList.contains('dragging') };
    }),
    shieldDisplay: getComputedStyle(document.getElementById('tile-drag-shield')).display,
    tileBtnPressed: document.getElementById('tile-tabs').getAttribute('aria-pressed'),
    tileBtnIcon: (document.querySelector('#tile-tabs use') || { getAttribute: function () { return ''; } }).getAttribute('href'),
    activeTabId: activeTabId,
    appWebviews: document.querySelectorAll('#webview-container webview').length,
    activeWebviews: document.querySelectorAll('webview.active').length,
    bodyClasses: document.body.className
  };
})()`;

const GUEST_STATE_CODE = `(async function(){
  var out = [];
  for (var i = 0; i < tabs.length; i++) {
    var t = tabs[i];
    var info = null;
    try {
      info = await t.webview.executeJavaScript("({ title: document.title, marker: (document.body && document.body.dataset.diag) || '', scrollY: Math.round(window.scrollY), ready: document.readyState })");
    } catch (e) { info = { error: String((e && e.message) || e) }; }
    out.push(Object.assign({ id: t.id, url: t.url, tabTitle: t.title, inTile: !!(t.webview && t.webview.closest('#tile-view')), inApp: !!(t.webview && t.webview.closest('#webview-container')) }, info));
  }
  return out;
})()`;

function rangesClose(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1.5 : eps); }
function sameBounds(a, b) {
  return !!a && !!b && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 &&
    Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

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
    // 选加载了 index.html 的主窗口，避免抓到隐藏辅助窗口（例如 PDF 朗读等后台窗口）。
    win = list.find(function (w) {
      try { return String(w.webContents.getURL() || '').indexOf('index.html') >= 0; } catch (_) { return false; }
    }) || null;
    if (win) break;
  }
  if (!win) { finish({ fails: ['未创建主窗口'] }); return; }
  // 诊断窗口置顶，避免被用户自己的窗口遮挡后 rAF/输入事件被系统节流导致误报。
  try { win.setAlwaysOnTop(true); } catch (_) { /* ignore */ }
  const wc = win.webContents;
  const js = function (code) { return wc.executeJavaScript(code, true); };
  const snap = function () { return js(SNAP_CODE); };
  const guestState = function () { return js(GUEST_STATE_CODE); };
  async function waitGuests(count, markers) {
    let last = null;
    for (let i = 0; i < 70; i++) {
      try { last = await guestState(); } catch (_) { last = null; }
      if (last && last.length === count && last.every(function (g) {
        return !g.error && g.ready === 'complete' && (!markers || markers.indexOf(g.marker) >= 0);
      })) return last;
      await wait(200);
    }
    return last;
  }
  async function mouseDown(x, y) {
    const px = Math.round(x), py = Math.round(y);
    await wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
    await wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
    await wait(50);
  }
  async function mouseMoveHeld(x, y) {
    await wc.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y), button: 'left', buttons: 1 });
    await wait(45);
  }
  async function mouseUp(x, y) {
    const px = Math.round(x), py = Math.round(y);
    await wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
    await wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
    await wait(90);
  }
  async function clickAt(x, y) {
    const px = Math.round(x), py = Math.round(y);
    await wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
    await wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
    await wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
    await wait(220);
  }
  async function captureShot() {
    try {
      const img = await wc.capturePage();
      fs.writeFileSync(SHOT, img.toPNG());
      log.push('截图已保存：' + SHOT);
    } catch (e) {
      log.push('截图失败：' + String((e && e.message) || e));
    }
  }
  function widthsOf(s) { return s.panes.map(function (p) { return p.width; }); }
  function widthsSumOk(s) {
    const total = s.panes.reduce(function (a, p) { return a + p.width; }, 0) + s.dividerCount * 8;
    return rangesClose(total, s.viewRect.width, 2);
  }
  function layoutChecks(label, s) {
    exp(s.tileMode, label + '：body 缺少 tile-mode');
    exp(s.viewDisplay === 'flex', label + '：#tile-view 应为 flex，实际 ' + s.viewDisplay);
    // 平铺视图只占工具栏/收藏夹栏下方的浏览器内容区（即截图红框范围），不是整个窗口
    exp(rangesClose(s.viewRect.left, s.appMainRect.left, 1.5), label + '：平铺视图左边应与浏览器内容区一致 ' + s.viewRect.left + '/' + s.appMainRect.left);
    exp(rangesClose(s.viewRect.top, s.bookmarksRect.bottom, 1.5), label + '：平铺视图顶部应紧贴收藏夹栏下方，实际 top=' + s.viewRect.top + ' 收藏夹栏底=' + s.bookmarksRect.bottom);
    exp(rangesClose(s.viewRect.width, s.appMainRect.width, 1.5), label + '：平铺视图宽度应等于浏览器内容区宽度 ' + s.viewRect.width + '/' + s.appMainRect.width);
    exp(rangesClose(s.viewRect.height, s.innerH - s.viewRect.top, 1.5), label + '：平铺视图应延伸到窗口底部，实际高 ' + s.viewRect.height + ' 可用 ' + (s.innerH - s.viewRect.top));
    exp(s.toolbarDisplay !== 'none' && s.bookmarksDisplay !== 'none', label + '：工具栏和收藏夹栏应保持显示');
    exp(s.sidebarDisplay !== 'none' && s.appMainDisplay !== 'none', label + '：侧边栏与普通浏览区容器应保持显示');
    exp(s.tabBarDisplay === 'none' && s.webviewContainerDisplay === 'none', label + '：并排时普通标签栏与网页容器应让位（实际 ' + s.tabBarDisplay + '/' + s.webviewContainerDisplay + '）');
    exp(s.appWebviews === 0, label + '：普通 webview 容器应清空，实际仍有 ' + s.appWebviews);
    exp(s.dividerCount === s.paneCount - 1, label + '：分隔线数量应为列数-1');
    exp(widthsSumOk(s), label + '：各列宽 + 分隔线应等于内容区宽度 ' + s.viewRect.width);
    s.panes.forEach(function (p, i) {
      exp(rangesClose(p.top, s.viewRect.top) && rangesClose(p.height, s.viewRect.height), label + '：第' + (i + 1) + '列未从内容区顶部到底部占满高度 ' + p.top + '/' + p.height + ' vs ' + s.viewRect.top + '/' + s.viewRect.height);
      exp(rangesClose(p.chromeHeight + p.bodyHeight, p.height), label + '：第' + (i + 1) + '列外壳+网页高度不等于列高');
      exp(!!p.webview && p.webview.display !== 'none', label + '：第' + (i + 1) + '列 webview 不可见');
      if (p.webview) {
        exp(rangesClose(p.webview.width, p.width, 2), label + '：第' + (i + 1) + '列 webview 未占满列宽 ' + p.webview.width + '/' + p.width);
        exp(rangesClose(p.webview.height, p.bodyHeight, 2), label + '：第' + (i + 1) + '列 webview 未占满网页区高度 ' + p.webview.height + '/' + p.bodyHeight);
      }
      // 关闭标签 + 后退/前进/刷新 = 4 个按钮；每列不再有最小化/最大化/关闭窗口/退出并排按钮
      exp(p.buttons === 4, label + '：第' + (i + 1) + '列应有 4 个按钮（关闭标签/后退/前进/刷新），实际 ' + p.buttons);
      exp(p.winButtons === 0, label + '：第' + (i + 1) + '列不应包含最小化/最大化/关闭窗口按钮，实际 ' + p.winButtons);
      exp(p.exitButtons === 0, label + '：第' + (i + 1) + '列不应包含退出并排按钮，实际 ' + p.exitButtons);
    });
    s.dividers.forEach(function (d, i) {
      exp(rangesClose(d.width, 8, 0.6), label + '：分隔线' + (i + 1) + '宽度应为 8px，实际 ' + d.width);
      exp(rangesClose(d.top, s.viewRect.top) && rangesClose(d.height, s.viewRect.height), label + '：分隔线' + (i + 1) + '高度应充满内容区，实际 top=' + d.top + ' height=' + d.height);
      exp(d.role === 'separator' && d.tabIndex === 0, label + '：分隔线' + (i + 1) + '应可聚焦且语义为 separator');
    });
  }

  await wait(1800);
  if (win.isMaximized()) { win.unmaximize(); await wait(400); }
  const wa = screen.getPrimaryDisplay().workArea;
  const preW = Math.min(1180, wa.width - 100);
  const preH = Math.min(760, wa.height - 100);
  win.setBounds({ x: wa.x + 40, y: wa.y + 40, width: preW, height: preH });
  await wait(450);
  win.focus();
  win.moveTop();
  await wait(250);
  const preBounds = win.getBounds();
  log.push('工作区=' + JSON.stringify(wa) + ' 进入前窗口=' + JSON.stringify(preBounds));

  // 三个本地标签页：页面里带 data-diag 标记与 3000px 高度，便于验证载入与滚动位置保留。
  await js('navigate(' + JSON.stringify(base + '/one') + '); createTab(' + JSON.stringify(base + '/two') + ', false); createTab(' + JSON.stringify(base + '/three') + ', false); true');
  let g0 = await waitGuests(3, ['one', 'two', 'three']);
  log.push('载入后 guests=' + JSON.stringify(g0));
  exp(!!g0 && g0.length === 3 && g0.every(function (g) { return !g.error && g.ready === 'complete' && g.marker; }), '初始三个本地页面应全部加载完成');
  const ids0 = await js('tabs.map(function(t){ return t.id; })');
  log.push('初始 tabs=' + JSON.stringify(ids0));
  exp(ids0.length === 3, '初始应有 3 个标签页，实际 ' + ids0.length);
  exp(!win.isMaximized(), '进入并排前窗口应处于非最大化（便于验证进入并排不改窗口大小）');

  // 记录滚动位置，作为「换父节点不重载页面」的证据。
  const scrollSet = await js('(async function(){ var out=[]; for (var i=0;i<tabs.length;i++){ try { out.push(await tabs[i].webview.executeJavaScript("window.scrollTo(0, 180); Math.round(window.scrollY)")); } catch(e){ out.push(-1); } } return out; })()');
  await wait(200);
  log.push('进入前滚动位置=' + JSON.stringify(scrollSet));
  exp(Array.isArray(scrollSet) && scrollSet[0] === 180, '进入并排前活动标签应能滚动到 180，实际 ' + JSON.stringify(scrollSet));

  // 记录普通界面工具栏截图（人工确认新增按钮位置与换行），再进入并排视图。
  try {
    const beforeImg = await wc.capturePage();
    fs.writeFileSync(BEFORE_SHOT, beforeImg.toPNG());
    log.push('进入前工具栏截图：' + BEFORE_SHOT);
  } catch (_) { /* 截图失败不影响断言 */ }

  // 1) 点击工具栏按钮进入并排视图：窗口大小不变，平铺只占工具栏/收藏夹栏下方的内容区。
  await js('document.getElementById("tile-tabs").click(); true');
  await wait(700);
  const boundsAfterEnter = win.getBounds();
  exp(!win.isMaximized(), '进入并排不应最大化窗口');
  exp(sameBounds(preBounds, boundsAfterEnter), '进入并排不应改变窗口大小/位置：进入前 ' + JSON.stringify(preBounds) + ' 进入后 ' + JSON.stringify(boundsAfterEnter));
  const s1 = await snap();
  log.push('进入并排：window=' + JSON.stringify(boundsAfterEnter) + ' tileRect=' + JSON.stringify(s1.viewRect) + ' widths=' + JSON.stringify(widthsOf(s1)) + ' max=' + win.isMaximized());
  layoutChecks('进入并排', s1);
  exp(s1.paneCount === 3, '并排后应有 3 列，实际 ' + s1.paneCount);
  exp(s1.tileBtnPressed === 'true', '并排按钮 aria-pressed 应为 true');
  exp(s1.tileBtnIcon === '#i-tile-exit', '并排中主工具栏按钮图标应切换为退出并排图标 #i-tile-exit，实际 ' + s1.tileBtnIcon);
  exp(s1.panes.every(function (p) { return p.active === (p.id === s1.activeTabId); }), '并排后活动列标记应与 activeTabId 一致');
  const w1 = widthsOf(s1);
  exp(Math.max.apply(null, w1) - Math.min.apply(null, w1) <= 1.5, '初次进入各列应等宽，实际 ' + JSON.stringify(w1));
  s1.panes.forEach(function (p, i) {
    const want = PAGES[['one', 'two', 'three'][i]];
    exp(p.title === want.title, '第' + (i + 1) + '列标题应为 ' + want.title + '，实际 ' + p.title);
    exp(p.url === base + '/' + ['one', 'two', 'three'][i], '第' + (i + 1) + '列地址栏不匹配：' + p.url);
  });
  let g1 = await waitGuests(3, ['one', 'two', 'three']);
  // 滚动恢复在双 rAF 后写回；窗口被遮挡/负载高时 rAF 可能被节流，这里轮询等待。
  for (let i = 0; i < 20; i++) {
    if (g1 && g1.every(function (g) { return g.scrollY === 180; })) break;
    await wait(150);
    g1 = await guestState();
  }
  log.push('并排后 guests=' + JSON.stringify(g1));
  exp(!!g1 && g1.every(function (g, i) { return g.marker === ['one', 'two', 'three'][i] && g.inTile && !g.inApp; }), '并排后每个 webview 应位于各自列中且页面标记不变');
  exp(!!g1 && g1.every(function (g) { return g.scrollY === 180; }), '换父节点进入并排后页面滚动位置应保留 180，实际 ' + JSON.stringify(g1 && g1.map(function (g) { return g.scrollY; })));
  await captureShot();

  // 2) 点击列标题栏与网页内容，活动列应跟着切换（网页内点击经 webview-preload 转发）。
  const titleRect = await js('(function(){ var p=document.querySelectorAll(".tile-pane")[2]; var r=p.querySelector(".tile-pane-title").getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()');
  await clickAt(titleRect.x, titleRect.y);
  const activeAfterTitle = await js('activeTabId');
  exp(activeAfterTitle === ids0[2], '点击第 3 列标题栏后活动标签应切到第 3 个，实际 ' + activeAfterTitle + ' 期望 ' + ids0[2]);
  const sActive = await snap();
  exp(sActive.panes[2].active && !sActive.panes[0].active, '点击第 3 列后仅第 3 列应有 active 标记');
  const pane0Center = { x: sActive.panes[0].left + sActive.panes[0].width / 2, y: sActive.panes[0].top + sActive.panes[0].chromeHeight + 160 };
  await clickAt(pane0Center.x, pane0Center.y);
  await wait(250);
  const activeAfterGuest = await js('activeTabId');
  exp(activeAfterGuest === ids0[0], '点击第 1 列网页内容后活动标签应切回第 1 个，实际 ' + activeAfterGuest + ' 期望 ' + ids0[0]);

  // 3) 真实鼠标拖动第一条分隔线：只改相邻两列，宽度逐步跟手，指针经过 webview 上方也不断。
  const div0 = s1.dividers[0];
  const dragX = Math.round(div0.left + div0.width / 2);
  const dragY = Math.round(s1.viewRect.top + s1.viewRect.height / 2);
  await mouseDown(dragX, dragY);
  const dragStart = await js('({ resizing: document.body.classList.contains("tile-resizing"), shield: getComputedStyle(document.getElementById("tile-drag-shield")).display, dragging: !!document.querySelector(".tile-divider.dragging") })');
  exp(dragStart.resizing && dragStart.dragging, '按下分隔线后应进入拖拽态：' + JSON.stringify(dragStart));
  exp(dragStart.shield === 'block', '拖拽期间应显示全窗遮罩，实际 ' + dragStart.shield);
  const stepResults = [];
  for (const dx of [20, 60, 100, 120]) {
    await mouseMoveHeld(dragX + dx, dragY);
    // 鼠标事件在窗口被遮挡或主线程繁忙时可能延迟送达，轮询到列宽跟手为止。
    let sStep = await snap();
    for (let k = 0; k < 15 && !rangesClose(sStep.panes[0].width, w1[0] + dx, 2); k++) {
      await wait(80);
      sStep = await snap();
    }
    stepResults.push({ dx: dx, widths: widthsOf(sStep) });
    exp(rangesClose(sStep.panes[0].width, w1[0] + dx, 2), '拖到 +' + dx + 'px 时第 1 列应跟手到 ' + (w1[0] + dx) + '，实际 ' + sStep.panes[0].width);
    exp(rangesClose(sStep.panes[1].width, w1[1] - dx, 2), '拖到 +' + dx + 'px 时第 2 列应为 ' + (w1[1] - dx) + '，实际 ' + sStep.panes[1].width);
    exp(rangesClose(sStep.panes[2].width, w1[2], 2), '拖到 +' + dx + 'px 时第 3 列不应变化，实际 ' + sStep.panes[2].width + ' 初始 ' + w1[2]);
    exp(widthsSumOk(sStep), '拖拽到 +' + dx + 'px 时总宽应保持窗口宽');
  }
  log.push('拖动步进=' + JSON.stringify(stepResults));
  await mouseUp(dragX + 120, dragY);
  const s2 = await snap();
  exp(!s2.resizing && s2.shieldDisplay === 'none' && !s2.dividers[0].dragging, '松开鼠标后应退出拖拽态并隐藏遮罩');
  log.push('拖动 120px 后 widths=' + JSON.stringify(widthsOf(s2)));
  layoutChecks('拖动后', s2);

  // 4) 继续拖到最右：右侧列在最小宽度处夹紧；再拖到最左：左侧列夹紧。
  const pairBefore = s2.panes[0].width + s2.panes[1].width;
  const divA = s2.dividers[0];
  await mouseDown(divA.left + divA.width / 2, dragY);
  await mouseMoveHeld(s2.viewRect.left + s2.viewRect.width - 20, dragY);
  await mouseUp(s2.viewRect.left + s2.viewRect.width - 20, dragY);
  const s3 = await snap();
  log.push('拖到最右 widths=' + JSON.stringify(widthsOf(s3)));
  exp(rangesClose(s3.panes[1].width, 160, 2), '拖到最右时第 2 列应夹在最小宽度 160，实际 ' + s3.panes[1].width);
  exp(rangesClose(s3.panes[0].width + s3.panes[1].width, pairBefore, 2), '夹紧时相邻两列总宽应保持不变');
  exp(rangesClose(s3.panes[2].width, s2.panes[2].width, 2), '夹紧时第 3 列不应受影响');
  exp(widthsSumOk(s3), '夹紧后总宽应保持窗口宽');
  const divB = s3.dividers[0];
  await mouseDown(divB.left + divB.width / 2, dragY);
  await mouseMoveHeld(s3.viewRect.left + 20, dragY);
  await mouseUp(s3.viewRect.left + 20, dragY);
  const s4 = await snap();
  log.push('拖到最左 widths=' + JSON.stringify(widthsOf(s4)));
  exp(rangesClose(s4.panes[0].width, 160, 2), '拖到最左时第 1 列应夹在最小宽度 160，实际 ' + s4.panes[0].width);
  exp(rangesClose(s4.panes[0].width + s4.panes[1].width, pairBefore, 2), '左夹紧时相邻两列总宽应保持不变');
  layoutChecks('极限拖动后', s4);

  // 5) 键盘方向键微调 + 双击分隔线恢复等宽。
  const beforeKey = widthsOf(s4);
  const keyRes = await js('(function(){ var d=document.querySelectorAll(".tile-divider")[0]; d.focus(); d.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); return true; })()');
  await wait(80);
  const sKey = await snap();
  log.push('方向键微调前=' + JSON.stringify(beforeKey) + ' 后=' + JSON.stringify(widthsOf(sKey)));
  exp(rangesClose(sKey.panes[0].width, beforeKey[0] + 24, 2), 'ArrowRight 应让第 1 列加宽 24px，实际 ' + widthsOf(sKey));
  exp(rangesClose(sKey.panes[1].width, beforeKey[1] - 24, 2), 'ArrowRight 应让第 2 列缩窄 24px，实际 ' + widthsOf(sKey));
  await js('document.querySelectorAll(".tile-divider")[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })); true');
  await wait(80);
  const s5 = await snap();
  const w5 = widthsOf(s5);
  log.push('双击分隔线后 widths=' + JSON.stringify(w5));
  exp(Math.max.apply(null, w5) - Math.min.apply(null, w5) <= 1.5, '双击分隔线后各列应恢复等宽，实际 ' + JSON.stringify(w5));
  exp(widthsSumOk(s5), '双击恢复等宽后总宽应保持窗口宽');

  // 6) 列内地址栏导航：在第 3 列输入 /four 回车，该列应加载新页面，其余列不变。
  const navRes = await js('(function(){ var p=document.querySelectorAll(".tile-pane")[2]; var input=p.querySelector(".tile-pane-url"); input.value=' + JSON.stringify(base + '/four') + '; input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()');
  let gNav = null;
  for (let i = 0; i < 50; i++) {
    await wait(200);
    gNav = await guestState();
    if (gNav && gNav[2] && gNav[2].marker === 'four' && gNav[2].ready === 'complete') break;
  }
  log.push('列内导航后 guests=' + JSON.stringify(gNav && gNav.map(function (g) { return { marker: g.marker, title: g.title, url: g.url }; })));
  exp(!!gNav && gNav[0].marker === 'one' && gNav[1].marker === 'two' && gNav[2].marker === 'four', '第 3 列输入地址回车后只应让第 3 列导航到 PAGE FOUR');
  const sNav = await snap();
  exp(sNav.panes[2].title === 'PAGE FOUR', '列内导航后第 3 列标题应更新为 PAGE FOUR，实际 ' + sNav.panes[2].title);
  exp(sNav.panes[2].url === base + '/four', '列内导航后第 3 列地址栏应更新为 /four，实际 ' + sNav.panes[2].url);
  exp(sNav.panes[0].url === base + '/one' && sNav.panes[1].url === base + '/two', '第 3 列导航不应影响其它列地址栏');

  // 7) 并排期间新建标签（智能体 / window.open 路径）→ 自动追加一列；点列上的关闭按钮删除该列并重排。
  await js('createTab(' + JSON.stringify(base + '/two?extra=1') + ', true); true');
  await wait(600);
  const sNew = await snap();
  log.push('并排中新建标签后 paneCount=' + sNew.paneCount + ' widths=' + JSON.stringify(widthsOf(sNew)));
  exp(sNew.paneCount === 4 && sNew.dividerCount === 3, '并排中新建标签后应变为 4 列 3 条分隔线，实际 ' + sNew.paneCount + '/' + sNew.dividerCount);
  layoutChecks('新建标签后', sNew);
  exp(sNew.panes[3].active, '并排中新建标签应为活动列');
  await js('document.querySelectorAll(".tile-pane")[3].querySelector(".tile-tab-close").click(); true');
  await wait(450);
  const sClosed = await snap();
  log.push('关闭新列后 paneCount=' + sClosed.paneCount + ' widths=' + JSON.stringify(widthsOf(sClosed)));
  exp(sClosed.paneCount === 3 && sClosed.dividerCount === 2, '点击列上的标签关闭按钮后应回到 3 列 2 条分隔线，实际 ' + sClosed.paneCount + '/' + sClosed.dividerCount);
  exp(sClosed.dividers.every(function (d, i) { return d.index === String(i); }), '删除一列后分隔线序号应重新连续：' + JSON.stringify(sClosed.dividers.map(function (d) { return d.index; })));
  layoutChecks('关闭新列后', sClosed);
  const idsAfterClose = await js('tabs.map(function(t){ return t.id; })');
  exp(idsAfterClose.length === 3 && idsAfterClose[0] === ids0[0] && idsAfterClose[1] === ids0[1] && idsAfterClose[2] === ids0[2], '关闭新列后原 3 个标签应保留且顺序不变');

  // 8) 点击主工具栏并排按钮退出：恢复普通界面、webview 回原容器、仅活动标签可见、窗口大小不变。
  await js('document.getElementById("tile-tabs").click(); true');
  await wait(600);
  const sExit = await snap();
  const boundsAfterExit = win.getBounds();
  log.push('退出并排：max=' + win.isMaximized() + ' bounds=' + JSON.stringify(boundsAfterExit) + ' 进入前=' + JSON.stringify(preBounds));
  exp(!win.isMaximized(), '退出并排不应改变窗口最大化状态');
  exp(sameBounds(preBounds, boundsAfterExit), '退出并排不应改变窗口大小/位置');
  exp(sExit.appWebviews === 3 && sExit.paneCount === 0 && sExit.dividerCount === 0, '退出并排后 3 个 webview 应回到 #webview-container 且列清空，实际 app=' + sExit.appWebviews + ' panes=' + sExit.paneCount);
  exp(!sExit.tileMode && sExit.viewDisplay === 'none', '退出并排后应移除 tile-mode 且隐藏平铺视图');
  exp(sExit.appMainDisplay !== 'none' && sExit.sidebarDisplay !== 'none', '退出并排后侧边栏与普通浏览区应保持显示');
  exp(sExit.tabBarDisplay !== 'none' && sExit.webviewContainerDisplay !== 'none', '退出并排后普通标签栏与网页容器应恢复显示');
  exp(sExit.tileBtnPressed === 'false', '退出后并排按钮 aria-pressed 应回到 false');
  exp(sExit.tileBtnIcon === '#i-tiles', '退出后主工具栏按钮图标应恢复为三栏图标 #i-tiles，实际 ' + sExit.tileBtnIcon);
  exp(sExit.activeWebviews === 1, '退出后普通模式只应有 1 个 webview 带 active，实际 ' + sExit.activeWebviews);
  const activeAfterExit = await js('activeTabId');
  exp(idsAfterClose.indexOf(activeAfterExit) >= 0, '退出后 activeTabId 应指向现存标签，实际 ' + activeAfterExit);
  let gExit = await waitGuests(3, ['one', 'two', 'four']);
  log.push('退出后 guests=' + JSON.stringify(gExit && gExit.map(function (g) { return { marker: g.marker, title: g.title, inApp: g.inApp, inTile: g.inTile }; })));
  exp(!!gExit && gExit.every(function (g, i) { return g.marker === ['one', 'two', 'four'][i] && g.inApp && !g.inTile; }), '退出后 webview 应回到普通容器且页面仍保持加载状态');

  // 9) 再次点击工具栏按钮可重新进入；宿主界面聚焦时按 Esc 可退出，窗口大小始终不变。
  await js('document.getElementById("tile-tabs").click(); true');
  await wait(650);
  const sRe = await snap();
  log.push('再次进入：max=' + win.isMaximized() + ' bounds=' + JSON.stringify(win.getBounds()) + ' paneCount=' + sRe.paneCount + ' widths=' + JSON.stringify(widthsOf(sRe)));
  exp(!win.isMaximized() && sameBounds(preBounds, win.getBounds()), '再次进入也不应改变窗口大小或最大化状态');
  exp(sRe.tileMode && sRe.paneCount === 3, '退出后再次点击按钮应能重新进入并排视图，实际 mode=' + sRe.tileMode + ' panes=' + sRe.paneCount);
  layoutChecks('再次进入', sRe);
  exp(Math.max.apply(null, widthsOf(sRe)) - Math.min.apply(null, widthsOf(sRe)) <= 1.5, '再次进入后各列应重新等宽，实际 ' + JSON.stringify(widthsOf(sRe)));
  await js('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true');
  await wait(500);
  const sEsc = await snap();
  exp(!sEsc.tileMode && sEsc.appWebviews === 3, '聚焦宿主界面按 Esc 应退出并排，mode=' + sEsc.tileMode + ' app=' + sEsc.appWebviews);
  exp(!win.isMaximized() && sameBounds(preBounds, win.getBounds()), 'Esc 退出后窗口大小应保持不变');

  result.snapshots = {
    entered: { widths: widthsOf(s1), inner: [s1.innerW, s1.innerH] },
    dragged120: widthsOf(s2),
    clampRight: widthsOf(s3),
    clampLeft: widthsOf(s4),
    resetEqual: w5,
    reentered: widthsOf(sRe)
  };
  finish();
}).catch(function (e) {
  finish({ fails: ['未捕获异常：' + String((e && e.stack) || e)] });
});
