'use strict';

/**
 * 回归：标签溢出时水平滚动条可用；标签栏/收藏夹栏不得是 app-region: drag。
 *
 * 背景：.tab-bar 与 #bookmarks-bar 曾是 -webkit-app-region: drag + overflow-x: auto。
 * Chromium 在拖拽区内不会把鼠标事件交给原生滚动条 —— 标签一多，水平滚动条
 * 就完全拖不动（修复前实测：真实鼠标拖 780px，scrollLeft 仍为 0）。
 * 拖拽能力改由工具栏和无框模式的顶部热区承担；另有全局 Alt+左键拖动。
 *
 * 默认运行：node diag-tab-scroll.js
 *   → 断言 CSS 计算值 + 合成滚轮事件映射为横向滚动，自动退出。
 *
 * 真实鼠标验证（可选，需外部配合；app-region 命中在 native 层，
 * CDP 事件会绕过它，必须用 mouse_event）：
 *   MB_REAL_DRAG=1 electron --no-sandbox diag-tab-scroll.js
 *   → 打印 READY 与坐标后等待 done.flag；用 PowerShell 执行
 *     tools/do-edge-drag.ps1，再创建 done.flag 即继续输出 scrollLeft 结果。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = __dirname;
const REAL_DRAG = process.env.MB_REAL_DRAG === '1';
const TMP = path.join(os.tmpdir(), 'mb-tab-scroll-probe');
fs.mkdirSync(TMP, { recursive: true });
const FLAG = path.join(TMP, 'done.flag');
try { fs.unlinkSync(FLAG); } catch (_) {}

process.env.MB_USER_DATA_DIR = path.join(TMP, 'userdata-' + Date.now());
process.env.MB_SHOW_PORT = process.env.MB_SHOW_PORT || '39329';
require(path.join(ROOT, 'main.js'));

const { app, BrowserWindow, screen } = require('electron');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win = null;
  for (let i = 0; i < 40; i++) {
    await wait(250);
    // 侧边栏遮罩窗口（__mbSidebarCover，19565a0 引入）也是 BrowserWindow，
    // getAllWindows() 不保证顺序，[0] 可能取到它——它没有 #tab-bar，
    // 后续 executeJavaScript 会以 null.insertBefore 崩溃。必须过滤掉。
    const list = BrowserWindow.getAllWindows().filter((w) => !w.__mbSidebarCover);
    if (list.length) { win = list[0]; break; }
  }
  if (!win) { console.log('NO_WINDOW'); app.quit(); return; }

  await wait(2000);
  win.setContentBounds({ x: 120, y: 100, width: 900, height: 700 });
  await wait(500);
  win.focus();
  win.moveTop();
  await wait(600);

  // 构造“标签多到显示不全”：直接插 DOM，避免创建几十个 webview 拖慢诊断。
  const geom = await win.webContents.executeJavaScript(`(() => {
    const bar = document.getElementById('tab-bar');
    for (let i = 0; i < 40; i++) {
      const b = document.createElement('button');
      b.className = 'tab';
      b.textContent = '标签 ' + i;
      b.style.minWidth = '180px';
      bar.insertBefore(b, bar.firstChild);
    }
    bar.scrollLeft = 0;
    const r = bar.getBoundingClientRect();
    return {
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      overflow: bar.scrollWidth - bar.clientWidth,
      tabBarRegion: getComputedStyle(bar).webkitAppRegion,
      bookmarksRegion: getComputedStyle(document.getElementById('bookmarks-bar')).webkitAppRegion,
      toolbarRegion: getComputedStyle(document.querySelector('.toolbar')).webkitAppRegion,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      scrollLeft: bar.scrollLeft
    };
  })()`);

  const fails = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  exp(geom.overflow > 100, '标签应溢出以出现水平滚动条，实际溢出 ' + geom.overflow);
  exp(geom.tabBarRegion === 'no-drag', '标签栏应为 no-drag 以保留滚动条，实际 ' + geom.tabBarRegion);
  exp(geom.bookmarksRegion === 'no-drag', '收藏夹栏应为 no-drag 以保留滚动条，实际 ' + geom.bookmarksRegion);
  exp(geom.toolbarRegion === 'drag', '工具栏仍应是窗口拖拽区，实际 ' + geom.toolbarRegion);

  // 合成滚轮：验证「竖向滚轮 → 横向滚动」的映射，无需真实鼠标。
  const wheelLeft = await win.webContents.executeJavaScript(`(() => {
    const bar = document.getElementById('tab-bar');
    bar.scrollLeft = 0;
    bar.dispatchEvent(new WheelEvent('wheel', { deltaY: 320, deltaX: 0, bubbles: true, cancelable: true }));
    return bar.scrollLeft;
  })()`);
  exp(wheelLeft >= 300, '竖向滚轮应映射为横向滚动，实际 scrollLeft=' + wheelLeft);

  let realAfter = null;
  if (REAL_DRAG) {
    const cb = win.getContentBounds();
    const sf = screen.getPrimaryDisplay().scaleFactor || 1;
    const startX = Math.round(cb.x + geom.rect.left + 55);
    const startY = Math.round(cb.y + geom.rect.bottom - 7);
    const dx = Math.round(Math.max(200, geom.rect.width - 130) / 30);
    const boundsBefore = win.getBounds();
    const info = { geom, startX, startY, dx, scaleFactor: sf, boundsBefore, ps: path.join(ROOT, 'tools', 'do-edge-drag.ps1') };
    fs.writeFileSync(path.join(TMP, 'info.json'), JSON.stringify(info, null, 2));
    console.log('READY ' + JSON.stringify(info));
    console.log('等待 done.flag: ' + FLAG);
    for (let i = 0; i < 600 && !fs.existsSync(FLAG); i++) await wait(100);
    if (!fs.existsSync(FLAG)) { console.log('TIMEOUT_WAITING_DRAG'); app.quit(); return; }
    await wait(400);
    realAfter = await win.webContents.executeJavaScript(`document.getElementById('tab-bar').scrollLeft`);
    exp(realAfter > 50, '真实鼠标拖动应使 scrollLeft 增长，实际 ' + realAfter);
    exp(JSON.stringify(win.getBounds()) === JSON.stringify(boundsBefore), '拖滚动条不应移动窗口');
  }

  console.log('======== 标签栏水平滚动条验证 ========');
  console.log('  ' + JSON.stringify({ overflow: geom.overflow, tabBarRegion: geom.tabBarRegion, bookmarksRegion: geom.bookmarksRegion, wheelLeft, realAfter }));
  if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('通过：滚动条/滚轮可用，窗口拖拽区未被削弱。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
