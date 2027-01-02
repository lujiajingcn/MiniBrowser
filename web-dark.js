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
  st = { id: wcId, on: false, attached: false, chain: Promise.resolve(), retries: 0, history: [] };
  states.set(wcId, st);
  try {
    wc.once('destroyed', () => {
      states.delete(wcId);
    });
    // 导航后 CDP 覆盖通常仍生效，但若期间被系统 detach 过，这里重挂补上。
    wc.on('did-navigate', () => {
      if (st.on) apply(wcId, true);
    });
    // 治愈性重发：override 挂在 renderer 上，跨进程交换（重定向链、bfcache 恢复
    // 等）会静默丢掉；dom-ready 是每篇新文档就绪的可靠锚点，幂等重发一次，
    // 盖住「did-navigate 时下发的 override 被随后的进程交换冲掉且不再有导航事件」
    // 的窗口（用户实测「有时新标签没进夜间模式」的最可能缺口）。
    wc.on('dom-ready', () => {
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
  if (!st) {
    // 目标不存在也要留痕：渲染层发来了 IPC 但 wc 已销毁/未挂载，
    // 这种「调用了却没落点」的情况正是失效排查需要的证据。
    traceLine({ wcId: id, t: new Date().toISOString(), on: !!on, ok: false, via: 'no-target' });
    return Promise.resolve({ ok: false, error: 'no-target' });
  }
  st.on = !!on;
  st.chain = st.chain
    .then(() => applyNow(id, st.on))
    .then((res) => {
      // 诊断轨迹：夜间化失效类问题（如「新标签有时不进夜间模式」）发生时，
      // 这里能看到每一步 attach/下发 的真实结果。
      const entry = {
        t: new Date().toISOString(),
        on: st.on,
        ok: !!(res && res.ok),
        via: res && res.via,
        err: res && res.error ? String(res.error).slice(0, 120) : '',
        url: (() => { try { return String(webContents.fromId(id).getURL()).slice(0, 90); } catch (_) { return ''; } })()
      };
      st.history.push(entry);
      if (st.history.length > 50) st.history.shift();
      traceLine(Object.assign({ wcId: id }, entry)); // 实时落盘，不等退出
      return res;
    })
    .catch((e) => ({ ok: false, error: (e && e.message) || String(e) }));
  return st.chain;
}

/** 单条轨迹实时追加落盘（失败静默，绝不影响主流程）。 */
function traceLine(obj) {
  try {
    const { app } = require('electron');
    if (!app) return;
    const path = require('node:path');
    const fs = require('node:fs');
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'web-dark-trace.log'), JSON.stringify(obj) + '\n');
  } catch (_) { /* ignore */ }
}

/** 退出时把全部轨迹落盘（诊断失效问题用；平时无感知）。 */
function flushTrace() {
  try {
    const { app } = require('electron');
    const lines = [];
    for (const st of states.values()) {
      for (const h of st.history) {
        lines.push(JSON.stringify(Object.assign({ wcId: st.id }, h)));
      }
    }
    if (!lines.length) return;
    const path = require('node:path');
    const fs = require('node:fs');
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'web-dark-trace.log'), lines.join('\n') + '\n');
  } catch (_) { /* ignore */ }
}
try {
  const { app } = require('electron');
  app.on('will-quit', flushTrace);
} catch (_) { /* ignore */ }

/** 注册 IPC：渲染层传 guest webContentsId + 开关意图。 */
function setupWebDark() {
  if (handlerInstalled) return;
  handlerInstalled = true;
  ipcMain.handle('mb-web-dark', async (_e, wcId, on) => apply(wcId, !!on));
}

/**
 * 渲染层决策日志桥：宿主窗口 console 里以 [night] 开头的消息写入轨迹文件。
 * 渲染层在「决定是否调用 mb-web-dark」的关键路径打 console.log('[night]', ...)，
 * 与主进程侧的 apply 轨迹合并成一条完整证据链（谁调了/谁没调/结果如何）。
 */
function setupNightConsoleBridge(win) {
  try {
    win.webContents.on('console-message', (_e, _level, message) => {
      if (typeof message === 'string' && message.indexOf('[night]') === 0) {
        traceLine({ t: new Date().toISOString(), src: 'renderer', msg: message.slice(0, 300) });
      }
    });
  } catch (_) { /* ignore */ }
}

module.exports = { setupWebDark, apply, setupNightConsoleBridge };
