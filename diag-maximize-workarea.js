'use strict';

/**
 * 回归验证：最大化后窗口必须严格等于显示器工作区（绝不能盖住系统任务栏）。
 *
 * 覆盖四条路径：
 *   1. 工具栏「最大化」按钮（生产 IPC 链路）→ 窗口 = 工作区，且不越界
 *   2. 再点一次「最大化」→ 还原到最初的位置与尺寸
 *   3. 原生最大化（Win+↑ / 双击任务栏按钮等外部触发）→ 同样收敛到工作区，
 *      不保留无边框窗口原生 maximize 那 8~9px 的隐形边框越界
 *   4. 最大化状态下，侧边栏不得再改窗口尺寸（mb-can-adjust-window-for-sidebar）
 *
 * 独立 userData / show-server 端口，不碰用户正在运行的实例。
 */

const path = require('node:path');
const os = require('node:os');

const DIAG_UD = path.join(os.tmpdir(), 'minibrowser-diag-maxwa-' + process.pid);
process.env.MB_USER_DATA_DIR = DIAG_UD;
process.env.MB_SHOW_PORT = String(39900 + (process.pid % 90));
const OUT = process.env.MB_DIAG_OUT || path.join(__dirname, 'diag-maximize-workarea.log');

const fs = require('node:fs');
const lines = [];
const fails = [];
function flush() { try { fs.writeFileSync(OUT, lines.join('\n'), 'utf8'); } catch (e) { /* ignore */ } }
function log(s) { lines.push(s); flush(); }
function exp(cond, msg) { if (!cond) fails.push(msg); log((cond ? '  [OK] ' : '  [FAIL] ') + msg); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

require('./main.js');
const { app, BrowserWindow, screen } = require('electron');
const { isMaximized } = require('./window-maximize');

function sameBounds(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** 允许 1~2px 的取整抖动（Windows 上 setBounds 回来后 getBounds() 偶尔差 1~2px）。 */
function nearBounds(a, b, tol) {
  return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol && Math.abs(a.height - b.height) <= tol;
}

app.whenReady().then(async () => {
  let win = null;
  for (let i = 0; i < 60 && !win; i++) {
    await sleep(250);
    const list = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    win = list.find((w) => {
      try { return /index\.html/.test(w.webContents.getURL()); } catch (_) { return false; }
    }) || null;
  }
  if (!win) { log('主窗口未创建'); flush(); app.exit(4); return; }

  log('==== 最大化 / 工作区回归验证 ====');
  const before = win.getBounds();
  const disp = screen.getDisplayMatching(before);
  const wa = disp.workArea;
  log('初始 bounds = ' + JSON.stringify(before));
  log('workArea    = ' + JSON.stringify(wa));

  // 1. 走生产 IPC 链路最大化
  await win.webContents.executeJavaScript(
    "window.electronAPI && window.electronAPI.windowControl && window.electronAPI.windowControl('max'), true"
  );
  await sleep(700);
  const maxed = win.getBounds();
  log('');
  log('[1] 工具栏「最大化」按钮');
  log('  bounds = ' + JSON.stringify(maxed) + ' isMaximized=' + win.isMaximized());
  exp(sameBounds(maxed, wa), '最大化后窗口矩形必须严格等于工作区（实际 ' + JSON.stringify(maxed) + '）');
  exp(maxed.y + maxed.height <= wa.y + wa.height, '窗口底边不得越过工作区底边（任务栏上沿）');
  exp(isMaximized(win), '应用内部应认为窗口处于最大化状态');

  // 4. 最大化状态下侧边栏不得改窗口尺寸（否则窗口会被缩窄，破坏最大化状态）
  const canAdjustMax = await win.webContents.executeJavaScript(
    "!!(window.electronAPI && window.electronAPI.canAdjustWindowForSidebarSync && window.electronAPI.canAdjustWindowForSidebarSync())"
  );
  exp(canAdjustMax === false, '最大化时侧边栏不得调整窗口尺寸（canAdjustWindowForSidebarSync 应为 false）');

  // 2. 再点一次还原
  await win.webContents.executeJavaScript(
    "window.electronAPI && window.electronAPI.windowControl && window.electronAPI.windowControl('max'), true"
  );
  await sleep(700);
  const restored = win.getBounds();
  log('');
  log('[2] 再次点击「最大化」→ 还原');
  log('  bounds = ' + JSON.stringify(restored));
  exp(nearBounds(restored, before, 2), '还原后必须回到最大化前的位置与尺寸（实际 ' + JSON.stringify(restored) + '）');

  // 还原后侧边栏又可以正常调整窗口尺寸了
  const canAdjustRestored = await win.webContents.executeJavaScript(
    "!!(window.electronAPI && window.electronAPI.canAdjustWindowForSidebarSync && window.electronAPI.canAdjustWindowForSidebarSync())"
  );
  exp(canAdjustRestored === true, '还原后侧边栏应能正常调整窗口尺寸');
  exp(!isMaximized(win), '还原后不应再认为处于最大化状态');

  // 3. 原生最大化（外部触发）也必须收敛到工作区
  win.maximize();
  await sleep(700);
  const nativeMax = win.getBounds();
  log('');
  log('[3] 原生最大化（Win+↑ 等外部触发）');
  log('  bounds = ' + JSON.stringify(nativeMax) + ' isMaximized(native)=' + win.isMaximized());
  exp(sameBounds(nativeMax, wa), '原生最大化也必须收敛到工作区，不留隐形边框越界（实际 ' + JSON.stringify(nativeMax) + '）');

  log('');
  if (fails.length) {
    log('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => log('  ✗ ' + f));
  } else {
    log('全部通过');
  }
  flush();
  app.exit(fails.length ? 1 : 0);
});
