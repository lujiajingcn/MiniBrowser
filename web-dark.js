'use strict';

/**
 * 网页夜间模式（主进程侧）。
 *
 * 手段：对 webview guest 的 webContents 挂一个 CDP 调试会话，下发
 *   Emulation.setAutoDarkModeOverride { enabled: true }
 * 让 Chromium（Blink）用原生自动深色算法重绘页面：白底变深、图片/视频保持原色，
 * 不改 prefers-color-scheme，导航后仍然生效（实测 Electron 31.7.7 / Chromium 126）。
 *
 * 备选兜底：本模块只负责 CDP。attach / sendCommand 失败时返回 { ok:false }，
 * 由渲染层（renderer.js applyWebNightToTab）改用 insertCSS 反色兜底。
 *
 * 生命周期：
 *  - 状态按 webContentsId 记在 states 里；
 *  - 关闭时先下发 enabled:false 再 detach；
 *  - guest 销毁（标签关闭/崩溃）时清理状态；
 *  - did-navigate / devtools-closed / debugger detach 后，若仍应为夜间态则重挂重下发，
 *    避免「打开过一次开发者工具后夜间模式静默失效」。
 */

const { webContents, ipcMain } = require('electron');

/** wcId -> { id, on, attached, chain, retries } */
const states = new Map();
let handlerInstalled = false;

function ensureState(wcId) {
  let st = states.get(wcId);
  if (st) return st;
  const wc = webContents.fromId(wcId);
  if (!wc || wc.isDestroyed()) return null;
  st = { id: wcId, on: false, attached: false, chain: Promise.resolve(), retries: 0 };
  states.set(wcId, st);
  try {
    wc.once('destroyed', () => {
      states.delete(wcId);
    });
    // 导航后 CDP 覆盖通常仍生效，但若期间被系统 detach 过，这里重挂补上。
    wc.on('did-navigate', () => {
      if (st.on) apply(wcId, true);
    });
    // 用户打开/关闭开发者工具可能导致调试会话被 detach：关闭时补挂一次。
    wc.on('devtools-closed', () => {
      if (st.on) apply(wcId, true);
    });
    wc.debugger.on('detach', () => {
      st.attached = false;
      if (!st.on) return;
      // 被外部原因（如打开 devtools）断开：有限次数自动重挂。
      if (st.retries >= 3) return;
      st.retries += 1;
      setTimeout(() => {
        const cur = states.get(wcId);
        if (cur && cur.on) apply(wcId, true);
      }, 400);
    });
  } catch (_) {
    /* 事件挂钩失败不影响按钮主流程 */
  }
  return st;
}

async function applyNow(wcId, on) {
  const st = states.get(wcId);
  if (!st) return { ok: false, error: 'no-target' };
  const wc = webContents.fromId(wcId);
  if (!wc || wc.isDestroyed()) {
    states.delete(wcId);
    return { ok: false, error: 'no-target' };
  }
  if (!on) {
    try {
      if (wc.debugger.isAttached()) {
        try {
          await wc.debugger.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: false });
        } catch (_) { /* 已断开/页面正在销毁，直接 detach 即可 */ }
        try { wc.debugger.detach(); } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }
    st.attached = false;
    st.retries = 0;
    return { ok: true, via: 'off' };
  }
  try {
    if (!wc.debugger.isAttached()) await wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: true });
    st.attached = true;
    st.retries = 0;
    return { ok: true, via: 'cdp' };
  } catch (e) {
    st.attached = false;
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach();
    } catch (_) { /* ignore */ }
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/**
 * 对指定 guest 设置/取消网页夜间模式。
 * 串行排队：快速连点开/关时保证命令按顺序落到同一个调试会话上。
 */
function apply(wcId, on) {
  const id = Number(wcId) || 0;
  const st = ensureState(id);
  if (!st) return Promise.resolve({ ok: false, error: 'no-target' });
  st.on = !!on;
  st.chain = st.chain
    .then(() => applyNow(id, st.on))
    .catch((e) => ({ ok: false, error: (e && e.message) || String(e) }));
  return st.chain;
}

/** 注册 IPC：渲染层传 guest webContentsId + 开关意图。 */
function setupWebDark() {
  if (handlerInstalled) return;
  handlerInstalled = true;
  ipcMain.handle('mb-web-dark', async (_e, wcId, on) => apply(wcId, !!on));
}

module.exports = { setupWebDark, apply };
