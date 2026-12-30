'use strict';

/**
 * 无边框窗口的「最大化 / 还原」。
 *
 * 【为什么不用 win.maximize()】
 * Windows 上无边框窗口的原生最大化有两个坑（都实测过）：
 *   1. maximized 矩形比工作区多出 Chromium 保留的隐形 resize 边框（实测四边各 8~9px），
 *      这部分正好压在系统任务栏上；
 *   2. 最大化状态下 setBounds 会被 Windows 直接忽略（实测无效），
 *      所以事后「把窗口收回工作区」这条路根本走不通。
 *
 * 【这里的做法】
 * 最大化 = 把窗口 bounds 显式设成目标显示器的工作区；
 * 还原   = 回到最大化前记录的 bounds。
 *
 * 【不变式】最大化后的窗口矩形 **严格等于** 显示器工作区。
 * 因此无论窗口是否置顶、是否带隐形边框，都不可能盖住系统任务栏。
 *
 * 【为什么自己维护 maximized 状态】
 * 不用原生 maximize 后，win.isMaximized() 恒为 false，而应用里有多处逻辑
 * 需要知道「当前是不是最大化」（侧边栏展开时不能改窗口尺寸、Alt 拖动前要先还原…）。
 * 所以这里提供统一的 isMaximized()，把「原生最大化」和「本模块模拟的最大化」
 * 都算进去，各处改用它即可保持行为一致。
 */

const { app, BrowserWindow, screen } = require('electron');

/** win -> { maximized: boolean, restoreBounds: object|null } */
const states = new WeakMap();

/**
 * 自身 setBounds 引发的 resize 事件不应清掉「最大化」状态。
 * 用计数而不是布尔量：setBounds 是同步的，但 resize 事件是异步派发的，
 * 布尔量在派发时早已复位，挡不住；这里靠「派发时 applying 已经归零」来判断，
 * 因此还需要配合下面的尺寸比对（见 onUserChanged）。
 */
let applying = 0;

function getState(win) {
  let s = states.get(win);
  if (!s) {
    s = { maximized: false, restoreBounds: null };
    states.set(win, s);
  }
  return s;
}

function nativeMaximized(win) {
  try { return !!win.isMaximized(); } catch (_) { return false; }
}

/**
 * 窗口是否处于最大化状态（原生最大化或本模块模拟的最大化都算）。
 * @param {import('electron').BrowserWindow} win
 */
function isMaximized(win) {
  if (!win || win.isDestroyed()) return false;
  const s = states.get(win);
  if (s && s.maximized) return true;
  return nativeMaximized(win);
}

/** 目标显示器：取窗口当前所在的那块屏（多屏时不会跑到别的屏上去）。 */
function targetDisplay(win) {
  try { return screen.getDisplayMatching(win.getBounds()); }
  catch (_) { return screen.getPrimaryDisplay(); }
}

/**
 * 最大化：把窗口铺满目标显示器的工作区。
 * @returns {boolean} 是否真的执行了
 */
function maximize(win) {
  if (!win || win.isDestroyed()) return false;
  const s = getState(win);
  if (s.maximized) return false;

  // 原生最大化状态下 getBounds() 拿到的是 maximized 矩形，
  // 先还原再取，才能记住用户真正想要的「还原尺寸」。
  if (nativeMaximized(win)) {
    try { win.unmaximize(); } catch (_) { /* ignore */ }
  }
  let bounds = null;
  try { bounds = Object.assign({}, win.getBounds()); } catch (_) { bounds = null; }

  const wa = targetDisplay(win).workArea;
  applying++;
  try {
    win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  } catch (_) { /* ignore */ }
  applying--;

  s.maximized = true;
  s.restoreBounds = bounds;
  return true;
}

/**
 * 还原：回到最大化前的尺寸与位置。
 * @returns {boolean} 是否真的执行了
 */
function restore(win) {
  if (!win || win.isDestroyed()) return false;
  const s = getState(win);
  const native = nativeMaximized(win);
  if (!s.maximized && !native) return false;

  const bounds = s.restoreBounds;
  s.maximized = false;
  s.restoreBounds = null;

  applying++;
  try {
    if (native) { try { win.unmaximize(); } catch (_) { /* ignore */ } }
    if (bounds) win.setBounds(bounds);
  } catch (_) { /* ignore */ }
  applying--;
  return true;
}

/**
 * 最大化 / 还原 切换。
 * @returns {'maximized'|'restored'}
 */
function toggle(win) {
  if (isMaximized(win)) {
    restore(win);
    return 'restored';
  }
  maximize(win);
  return 'maximized';
}

/**
 * 给窗口挂守卫：
 *  - 原生最大化（Win+↑、双击任务栏按钮等外部触发）统一收敛回工作区，
 *    与工具栏按钮的行为保持一致，也堵住隐形边框压住任务栏的路；
 *  - 用户手动改尺寸/位置时，自动退出「模拟最大化」状态。
 */
function setupWindowMaximize() {
  BrowserWindow.getAllWindows().forEach(attach);
  app.on('browser-window-created', (_event, win) => attach(win));
}

function attach(win) {
  if (!win || win.__mbMaximizeGuards) return;
  win.__mbMaximizeGuards = true;

  const onUserChanged = () => {
    const s = states.get(win);
    if (!s || !s.maximized) return;
    // 尺寸/位置已经和「铺满工作区」不一致 → 用户自己动过窗口，不再算最大化
    const wa = targetDisplay(win).workArea;
    let b = null;
    try { b = win.getBounds(); } catch (_) { b = null; }
    if (!b) return;
    if (b.x === wa.x && b.y === wa.y && b.width === wa.width && b.height === wa.height) return;
    s.maximized = false;
    s.restoreBounds = null;
  };
  win.on('resize', onUserChanged);
  win.on('move', onUserChanged);

  // 原生最大化：无边框窗口的 maximized 矩形会多出隐形 resize 边框（可能压住任务栏），
  // 这里统一改成「显式铺工作区」，与工具栏按钮完全一致。
  win.on('maximize', () => {
    setTimeout(() => {
      if (!win || win.isDestroyed() || !win.isMaximized()) return;
      const wa = targetDisplay(win).workArea;
      let b = null;
      try { b = win.getBounds(); } catch (_) { b = null; }
      if (!b) return;
      if (b.x === wa.x && b.y === wa.y && b.width === wa.width && b.height === wa.height) return;
      try { win.unmaximize(); } catch (_) { /* ignore */ }
      maximize(win);
    }, 0);
  });
}

module.exports = {
  isMaximized,
  maximize,
  restore,
  toggle,
  setupWindowMaximize,
};
