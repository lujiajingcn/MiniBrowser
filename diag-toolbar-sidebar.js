'use strict';
/**
 * 回归诊断：侧边栏宽度 / 展开状态变化时，窗口控制按钮必须始终在工具栏最右侧，
 * 且不能被扩展按钮挤到中间或与任何按钮重叠。
 *
 * 复现场景（用户截图）：侧边栏较宽时工具栏两行、窗口按钮在最右；侧边栏调窄后
 * 内容区变宽，若断点仍按窗口宽度判断，extra 不再换行，窗口按钮被挤到
 * 地址栏和搜索图标之间。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-toolbar-sidebar.js
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-toolbar-sidebar-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  app.setPath('userData', UD);
  const win = new BrowserWindow({
    width: 1200, height: 800, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1200);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  // 清掉侧边栏历史状态，保证从默认展开开始
  await js("try { localStorage.removeItem('mb_sidebar_collapsed'); localStorage.removeItem('mb_sidebar_width'); } catch(e){}; true");
  await win.webContents.reload();
  await wait(1000);

  const measure = () => js(`(function(){
    const box = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
        h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) };
    };
    const winCtl = box('.win-controls');
    const toolbar = box('.toolbar');
    const url = box('.url-bar');
    const extra = box('.extra-buttons');
    const sidebar = box('#sidebar');
    const appMain = box('.app-main');
    // 所有可见工具栏按钮
    const btns = Array.from(document.querySelectorAll('.toolbar button'))
      .filter(b => getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 0)
      .map(b => { const r = b.getBoundingClientRect(); return {
        id: b.id || b.className, x: Math.round(r.x), y: Math.round(r.y),
        w: Math.round(r.width), right: Math.round(r.right), bottom: Math.round(r.bottom)
      }; });
    // 窗口按钮与谁重叠（同一行内）
    const wc = box('#win-close');
    const overlaps = [];
    for (const b of btns) {
      if (b.id.indexOf('win-') === 0) continue;
      if (Math.abs(b.y - wc.y) >= 6) continue;
      const ox = Math.min(b.right, wc.right) - Math.max(b.x, wc.x);
      if (ox > 1) overlaps.push(b.id + '(右' + b.right + ')');
    }
    return {
      vw: window.innerWidth,
      sidebarW: sidebar ? sidebar.w : 0,
      appMainW: appMain ? appMain.w : 0,
      toolbar: toolbar,
      toolbarH: toolbar ? toolbar.h : 0,
      url: url,
      extra: extra,
      winCtl: winCtl,
      rows: Array.from(new Set(btns.map(b => b.y))).sort((a,b)=>a-b),
      overlaps,
      btnCount: btns.length
    };
  })()`);

  // 场景：窗口宽度固定 1100，侧边栏宽度从 320 逐步收窄到 160（覆盖用户两张图）
  for (const sidebarW of [320, 280, 260, 240, 220, 200, 180, 160]) {
    await js(`(function(){
      document.body.classList.remove('sidebar-collapsed');
      document.documentElement.style.setProperty('--sidebar-width', ${sidebarW} + 'px');
      return true;
    })()`);
    await win.setSize(1100, 800);
    await wait(420);
    const m = await measure();
    out.cases.push({ scenario: 'fixed-1100/sidebar-' + sidebarW, ...m });
    // 断言 1：窗口控制按钮必须紧贴工具栏右边缘（误差 ≤ 14px，含 padding）
    if (!m.winCtl || m.toolbar.right - m.winCtl.right > 14) {
      out.fails.push('侧边栏 ' + sidebarW + 'px：窗口按钮未靠最右 (toolbar.right=' +
        (m.toolbar && m.toolbar.right) + ', winCtl.right=' + (m.winCtl && m.winCtl.right) + ')');
    }
    // 断言 2：窗口按钮不能和任何扩展/地址栏按钮重叠
    if (m.overlaps.length) {
      out.fails.push('侧边栏 ' + sidebarW + 'px：窗口按钮重叠 ' + m.overlaps.join(', '));
    }
    // 断言 3：所有按钮仍可见
    if (m.btnCount < 18) {
      out.fails.push('侧边栏 ' + sidebarW + 'px：可见按钮只有 ' + m.btnCount + ' 个');
    }
    // 断言 4：窗口按钮必须在第一行（与后退按钮同 y 或更靠上）
    const back = await js(`(function(){var r=document.getElementById('back').getBoundingClientRect();return {y:Math.round(r.y)};})()`);
    if (m.winCtl && Math.abs(m.winCtl.y - back.y) > 4) {
      out.fails.push('侧边栏 ' + sidebarW + 'px：窗口按钮不在第一行 (win.y=' + m.winCtl.y + ', back.y=' + back.y + ')');
    }
  }

  // 场景：侧边栏收起，窗口从宽到窄
  await js("document.body.classList.add('sidebar-collapsed'); true");
  for (const width of [1400, 1100, 980, 900, 700, 500]) {
    await win.setSize(width, 800);
    await wait(420);
    const m = await measure();
    out.cases.push({ scenario: 'collapsed/window-' + width, ...m });
    if (!m.winCtl || m.toolbar.right - m.winCtl.right > 14) {
      out.fails.push('收起 ' + width + 'px：窗口按钮未靠最右 (toolbar.right=' +
        (m.toolbar && m.toolbar.right) + ', winCtl.right=' + (m.winCtl && m.winCtl.right) + ')');
    }
    if (m.overlaps.length) {
      out.fails.push('收起 ' + width + 'px：窗口按钮重叠 ' + m.overlaps.join(', '));
    }
    if (m.btnCount < 18) {
      out.fails.push('收起 ' + width + 'px：可见按钮只有 ' + m.btnCount + ' 个');
    }
  }

  // 截图：用户场景（侧边栏 180，窗口 1100）
  await js("document.body.classList.remove('sidebar-collapsed'); true");
  await js("document.documentElement.style.setProperty('--sidebar-width', '180px'); true");
  await win.setSize(1100, 800);
  await wait(600);
  try {
    const png = await win.webContents.capturePage();
    const shot = path.join(UD, 'sidebar-180.png');
    fs.writeFileSync(shot, png.toPNG());
    out.shot = shot;
  } catch (e) {
    out.shotError = String(e && e.message || e);
  }

  out.pass = out.fails.length === 0;
  finish(out);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e), fails: ['fatal'] }));
