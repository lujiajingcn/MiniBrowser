'use strict';

/**
 * 侧边栏切换遮罩与窗口同步调整。
 *
 * 【为什么需要遮罩】
 * Windows 上 setBounds 改变窗口位置/尺寸后，在新一帧渲染完成前，系统会把旧的
 * 窗口画面贴到新的窗口位置上（内容看起来瞬移/裁切一下，即用户看到的「闪一下」）。
 * 解决：切换前把浏览器主体截图到一个置顶的无边框遮罩窗口（位置 = 切换后
 * 浏览器主体的屏幕位置，前后不变），切换完成且主窗口已绘制新帧后再隐藏遮罩。
 * 展开时侧边栏出现在窗口左侧新区域，额外用一个遮罩显示新侧边栏的截图。
 * 每个窗口各自持有一对遮罩窗口与一次切换的上下文（按 win.id 隔离）：
 * 多窗口同时切换侧边栏时互不覆盖状态、互不隐藏对方遮罩。
 *
 * 【透明模式】
 * 透明（transparent / full-transparent）模式下主窗口大面积像素是透明的（桌面
 * 透出），旧的纯色不透明遮罩会露出一块底板；透明模式原先因此绕过遮罩，结果
 * resize 中间帧直接裸露，表现为点击切换侧边栏时「闪一下」。
 * 现在遮罩窗口本身也是透明窗口，按截图的 alpha 通道显示：不透明像素盖住旧
 * 画面，透明像素直接透出桌面。同时切换期间把主窗口临时隐藏（setOpacity(0)），
 * 否则遮罩的透明像素会透出主窗口 resize 过程中的错位旧帧；主窗口不可见后，
 * 遮罩呈现的是「旧画面的不透明部分 + 真实桌面」，与新帧就绪后的外观一致。
 * 恢复顺序必须是：先恢复主窗口 opacity=1，再隐藏遮罩（放在同一个同步任务里，
 * 中间不留帧），否则会露出只有桌面的一帧。
 */
const { BrowserWindow, ipcMain } = require('electron');
const { computeSidebarAdjustedBounds } = require('./window-bounds');
const { isMaximized: isWindowMaximized } = require('./window-maximize');

/**
 * 注册侧边栏遮罩 / 窗口调整相关的 IPC（需在 app ready 后调用）。
 * @returns {{ ensureSidebarCovers: (win: import('electron').BrowserWindow) => Promise<any> }}
 */
function setupSidebarCover() {
  const { screen } = require('electron');

  const sidebarCoversByWin = new Map(); // winId -> { page, side, ownerId, ready }
  const sidebarCoverStateByWin = new Map(); // winId -> 切换上下文
  let sidebarCoverTopTimer = null; // 切换瞬间持续保持遮罩在最上层（防止主窗口被系统抬起）

  function createSidebarCoverWindow() {
    const cover = new BrowserWindow({
      width: 120,
      height: 120,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      // 透明窗口：普通模式下遮罩页面铺不透明底色（见 showSidebarCover），
      // 透明模式下页面保持透明，按截图 alpha 透出桌面。
      transparent: true,
      backgroundColor: '#00000000',
      roundedCorners: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    cover.__mbSidebarCover = true;
    try {
      cover.setAlwaysOnTop(true, 'screen-saver');
    } catch (_) {
      cover.setAlwaysOnTop(true);
    }
    try {
      cover.setIgnoreMouseEvents(true);
    } catch (_) {
      /* ignore */
    }
    cover.loadURL(
      'data:text/html;charset=utf-8,' +
      encodeURIComponent(
        '<html style="background:transparent"><body style="margin:0;overflow:hidden;' +
        'width:100vw;height:100vh;background:transparent">' +
        '<img id="cover-img" style="position:fixed;inset:0;width:100vw;height:100vh;display:block" /></body></html>'
      )
    );
    return cover;
  }

  /** 当前所有存活的遮罩窗口（各窗口各自的一对）。 */
  function liveSidebarCovers() {
    const list = [];
    for (const covers of sidebarCoversByWin.values()) {
      if (!covers) continue;
      for (const c of [covers.page, covers.side]) {
        if (c && !c.isDestroyed()) list.push(c);
      }
    }
    return list;
  }

  /** 把所有可见的遮罩窗口重新抬到最上层，并在切换后的短时间内持续保持。 */
  function liftSidebarCovers(durationMs) {
    const lift = () => {
      for (const c of liveSidebarCovers()) {
        if (c.isVisible() && c.getOpacity() > 0) {
          try { c.moveTop(); } catch (_) { /* ignore */ }
        }
      }
    };
    lift();
    if (sidebarCoverTopTimer) {
      clearInterval(sidebarCoverTopTimer);
      sidebarCoverTopTimer = null;
    }
    const duration = durationMs === undefined ? 220 : durationMs;
    const started = Date.now();
    sidebarCoverTopTimer = setInterval(() => {
      if (!sidebarCoversByWin.size || Date.now() - started > duration) {
        clearInterval(sidebarCoverTopTimer);
        sidebarCoverTopTimer = null;
        return;
      }
      lift();
    }, 4);
  }

  /** 只销毁指定窗口自己的遮罩窗口与切换上下文，不影响其它窗口。 */
  function destroySidebarCovers(winId) {
    // 走一遍 hide：透明模式遮罩期间主窗口被隐藏（opacity=0），这里必须恢复，
    // 否则遮罩窗口意外重建（崩溃/销毁）时主窗口会永远不可见。
    hideSidebarCovers(winId);
    const covers = sidebarCoversByWin.get(winId) || null;
    sidebarCoversByWin.delete(winId);
    if (covers) {
      for (const c of [covers.page, covers.side]) {
        if (c && !c.isDestroyed()) {
          try { c.destroy(); } catch (_) { /* ignore */ }
        }
      }
    }
    if (!sidebarCoversByWin.size && sidebarCoverTopTimer) {
      clearInterval(sidebarCoverTopTimer);
      sidebarCoverTopTimer = null;
    }
  }

  /** 预热遮罩窗口：窗口保持「已显示但完全不透明（opacity=0）」状态，
   *  首次显示图像前先让它在不可见状态下完成绘制，再切到 opacity=1。
   *  直接 show/hide 的首次显示会晚一帧出现黑屏/旧帧，导致首次点击闪一下。 */
  async function warmUpSidebarCover(cover) {
    if (!cover || cover.isDestroyed()) return;
    try {
      cover.setBounds({ x: 0, y: 0, width: 2, height: 2 });
      cover.setOpacity(0);
      cover.showInactive();
    } catch (_) { /* ignore */ }
    try {
      await cover.webContents.executeJavaScript(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
      );
    } catch (_) { /* ignore */ }
  }

  async function ensureSidebarCovers(win) {
    const winId = win.id;
    let covers = sidebarCoversByWin.get(winId) || null;
    if (covers) {
      const dead = [covers.page, covers.side].some((c) => !c || c.isDestroyed());
      if (!dead) {
        if (covers.ready) { try { await covers.ready; } catch (_) { /* ignore */ } }
        return covers;
      }
      destroySidebarCovers(winId);
    }
    const page = createSidebarCoverWindow();
    const side = createSidebarCoverWindow();
    covers = { page, side, ownerId: winId, ready: null };
    sidebarCoversByWin.set(winId, covers);
    covers.ready = (async () => {
      try {
        await Promise.all([
          new Promise((resolve) => { page.webContents.once('did-finish-load', resolve);
            setTimeout(resolve, 1000); }),
          new Promise((resolve) => { side.webContents.once('did-finish-load', resolve);
            setTimeout(resolve, 1000); })
        ]);
      } catch (_) { /* ignore */ }
      await Promise.all([warmUpSidebarCover(page), warmUpSidebarCover(side)]);
    })();
    if (!win.__mbSidebarCoverHook) {
      win.__mbSidebarCoverHook = true;
      win.once('closed', () => {
        destroySidebarCovers(winId);
      });
    }
    await covers.ready;
    return covers;
  }

  async function showSidebarCover(cover, image, rect, bgColor) {
    if (!cover || cover.isDestroyed()) return false;
    if (!image || image.isEmpty()) return false;
    const dataUrl = image.toDataURL();
    // 普通模式 bgColor 是不透明底色（遮住截图里可能存在的透明像素）；
    // 透明模式 bgColor 为 transparent（或 rgba(0,0,0,0)），透明像素透出桌面。
    const bg = typeof bgColor === 'string' && bgColor ? bgColor : '#f5f7fa';
    try {
      await cover.webContents.executeJavaScript(
        'new Promise((resolve, reject) => {' +
        '  const im = document.getElementById("cover-img");' +
        '  const bg = ' + JSON.stringify(bg) + ';' +
        '  document.documentElement.style.background = bg;' +
        '  document.body.style.background = bg;' +
        '  im.onerror = () => reject(new Error("cover image load failed"));' +
        '  im.src = ' + JSON.stringify(dataUrl) + ';' +
        '  const done = () => resolve(true);' +
        '  const fail = () => reject(new Error("cover image decode failed"));' +
        '  if (im.decode) im.decode().then(done, fail); else if (im.complete) done(); else im.onload = done;' +
        '})'
      );
    } catch (_) {
      return false;
    }
    // 先保持不可见（opacity=0）移动窗口并绘制新图像，绘制完成后再显示，
    // 避免首次显示时露出空白/旧帧
    cover.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height))
    });
    if (!cover.isVisible()) cover.showInactive();
    try {
      await cover.webContents.executeJavaScript(
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
      );
    } catch (_) { /* ignore */ }
    // 大图从 dataURL 解码到真正合成上屏偶尔会晚一帧，多留一点时间再显示
    await new Promise((r) => setTimeout(r, 25));
    cover.setOpacity(1);
    liftSidebarCovers(220);
    return true;
  }

  /** 隐藏指定窗口自己的遮罩（只清该窗口的切换上下文并归零 opacity，不影响其它窗口）。
   *  透明模式遮罩期间主窗口是隐藏的（opacity=0）：必须先恢复主窗口 opacity=1，
   *  再撤遮罩 —— 两步在同一个同步任务内完成，中间不产生只露桌面的一帧。 */
  function hideSidebarCovers(winId) {
    const st = sidebarCoverStateByWin.get(winId) || null;
    sidebarCoverStateByWin.delete(winId);
    if (st && st.transparent) {
      try {
        const w = BrowserWindow.fromId(winId);
        if (w && !w.isDestroyed()) w.setOpacity(1);
      } catch (_) { /* ignore */ }
    }
    const covers = sidebarCoversByWin.get(winId) || null;
    if (!covers) return;
    for (const c of [covers.page, covers.side]) {
      if (c && !c.isDestroyed()) {
        try { c.setOpacity(0); } catch (_) { /* ignore */ }
      }
    }
  }

  async function prepareSidebarCover(event, payload) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { ok: false };
    if (isWindowMaximized(win) || win.isFullScreen() || win.isMinimized()) return { ok: false };
    if (!payload || !payload.rect) return { ok: false };
    const delta = Number(payload.delta);
    if (!Number.isFinite(delta) || delta === 0) return { ok: false };
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const next = computeSidebarAdjustedBounds(bounds, delta, display.workArea, 320);
    if (next.x === bounds.x && next.y === bounds.y &&
        next.width === bounds.width && next.height === bounds.height) {
      return { ok: false };
    }
    const content = win.getContentBounds();
    const rx = Math.max(0, Math.round(Number(payload.rect.x) || 0));
    const ry = Math.max(0, Math.round(Number(payload.rect.y) || 0));
    const rw = Math.min(Math.round(Number(payload.rect.width) || 0), content.width - rx);
    const rh = Math.min(Math.round(Number(payload.rect.height) || 0), content.height - ry);
    if (!(rw > 0 && rh > 0)) return { ok: false };
    const covers = await ensureSidebarCovers(win);
    if (win.isDestroyed()) return { ok: false };
    hideSidebarCovers(win.id);
    let image = null;
    try {
      image = await win.webContents.capturePage({ x: rx, y: ry, width: rw, height: rh });
    } catch (_) {
      image = null;
    }
    if (!image || image.isEmpty()) return { ok: false };
    const transparent = !!payload.transparent;
    // 透明模式保持透明底；普通模式必须补上不透明底色（透明遮罩窗口不再靠
    // 窗口 backgroundColor 兜底，背景交给页面铺，避免截图带透明像素时露桌面）。
    let bg = typeof payload.bgColor === 'string' && payload.bgColor ? payload.bgColor : '';
    if (transparent) bg = 'transparent';
    else if (!bg || bg === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(bg)) bg = '#f5f7fa';
    const shown = await showSidebarCover(
      covers.page,
      image,
      { x: content.x + rx, y: content.y + ry, width: rw, height: rh },
      bg
    );
    if (!shown) return { ok: false };
    sidebarCoverStateByWin.set(win.id, {
      winId: win.id,
      mode: payload.mode === 'expand' ? 'expand' : 'collapse',
      delta,
      next,
      prevWidth: bounds.width,
      oldContent: content,
      bounds,
      transparent
    });
    // 遮罩已显示后再隐藏主窗口：避免遮罩出现前露出桌面的一帧。
    if (transparent) {
      try { win.setOpacity(0); } catch (_) { /* ignore */ }
    }
    return { ok: true };
  }

  async function showSidebarPanelCover(event, payload) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { ok: false };
    if (!sidebarCoverStateByWin.has(win.id)) return { ok: false };
    if (!payload || !payload.rect) return { ok: false };
    const content = win.getContentBounds();
    const rx = Math.max(0, Math.round(Number(payload.rect.x) || 0));
    const ry = Math.max(0, Math.round(Number(payload.rect.y) || 0));
    const rw = Math.min(Math.round(Number(payload.rect.width) || 0), content.width - rx);
    const rh = Math.min(Math.round(Number(payload.rect.height) || 0), content.height - ry);
    if (!(rw > 0 && rh > 0)) return { ok: false };
    let image = null;
    try {
      image = await win.webContents.capturePage({ x: rx, y: ry, width: rw, height: rh });
    } catch (_) {
      image = null;
    }
    if (!image || image.isEmpty()) return { ok: false };
    const covers = await ensureSidebarCovers(win);
    if (win.isDestroyed()) return { ok: false };
    const st = sidebarCoverStateByWin.get(win.id);
    if (!st) return { ok: false };
    // 最终窗口内容区在屏幕上的位置（内容区相对窗口外框可能有偏移）
    const offsetX = st.oldContent.x - st.bounds.x;
    const offsetY = st.oldContent.y - st.bounds.y;
    const shown = await showSidebarCover(
      covers.side,
      image,
      {
        x: st.next.x + offsetX + rx,
        y: st.next.y + offsetY + ry,
        width: rw,
        height: rh
      },
      st.transparent ? 'transparent' : '#f5f7fa'
    );
    return { ok: shown };
  }

  ipcMain.handle('mb-sidebar-cover-prepare', prepareSidebarCover);
  ipcMain.handle('mb-sidebar-cover-sidebar', showSidebarPanelCover);
  ipcMain.handle('mb-sidebar-cover-hide', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) hideSidebarCovers(win.id);
    return true;
  });

  // 切换侧边栏时调整窗口尺寸：delta 为侧边栏可见宽度的变化量（展开为正、收起为负）。
  // 窗口同步增/减 delta 宽并保持右边缘不动，尽量让网页区大小不变；
  // 最大化 / 全屏 / 最小化状态下不调整（最大化时改 bounds 无效且会破坏还原尺寸）。
  // 返回 { bounds, prevWidth }（未调整返回 null），渲染层据此等待窗口 resize 生效后再
  // 释放对网页区宽度的临时锁定。
  const adjustWindowForSidebar = (event, delta) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return null;
    if (isWindowMaximized(win) || win.isFullScreen() || win.isMinimized()) return null;
    const d = Number(delta);
    if (!Number.isFinite(d) || d === 0) return null;
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const next = computeSidebarAdjustedBounds(bounds, d, display.workArea, 320);
    if (next.x !== bounds.x || next.width !== bounds.width) {
      win.setBounds(next, false);
    }
    // 窗口移动/缩放后系统可能把主窗口抬到遮罩之上，持续把遮罩置顶一小段时间
    if (sidebarCoversByWin.size) liftSidebarCovers(220);
    // 返回前后宽度：渲染层用「宽度变化量」判断窗口 resize 是否已生效
    // （window.innerWidth 与 BrowserWindow bounds.width 可能相差边框宽度）
    return { bounds: next, prevWidth: bounds.width };
  };
  ipcMain.handle('mb-adjust-window-for-sidebar', adjustWindowForSidebar);
  // 同步版本供正式窗口使用：阻塞渲染层直到窗口 resize 完成，页面布局变化与窗口尺寸
  // 变化之间不会插入中间帧。诊断脚本等不带同步标记的窗口不会调用这些通道。
  ipcMain.on('mb-can-adjust-window-for-sidebar', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    event.returnValue = !!(win && !win.isDestroyed() &&
      !isWindowMaximized(win) && !win.isFullScreen() && !win.isMinimized());
  });
  ipcMain.on('mb-adjust-window-for-sidebar-sync', (event, delta) => {
    event.returnValue = adjustWindowForSidebar(event, delta);
  });

  return { ensureSidebarCovers };
}

module.exports = { setupSidebarCover };
