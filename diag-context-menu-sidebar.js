'use strict';
/**
 * 回归：浏览器右键菜单（无框模式 / 刷新 / 标签页操作…）只出现在右侧浏览器区域。
 *
 * 左侧智能体面板是应用自己的 UI，在面板里右键不应弹出浏览器菜单；
 * 右侧的网页区、工具栏则必须照常弹出。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-context-menu-sidebar.js
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ROOT = __dirname;
const USER_DATA = path.join(os.tmpdir(), 'mb-ctx-sidebar-' + Date.now());
process.env.MB_USER_DATA_DIR = USER_DATA;
app.setPath('userData', USER_DATA);
const OUT = path.join(USER_DATA, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { try { fs.writeFileSync(OUT, JSON.stringify({ timeout: true })); } catch (_) {} app.exit(0); }, 40000);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      sandbox: false
    }
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1500);
  // 侧边栏拖宽（用户实际场景：520px），确保左侧面板区域够大
  await wc.executeJavaScript('document.documentElement.style.setProperty("--sidebar-width","520px"); true');
  await wait(300);

  const fails = [];
  const cases = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const menuShown = async () => wc.executeJavaScript(
    '!document.getElementById("context-menu").classList.contains("hidden")'
  );
  const rightClick = async (x, y) => {
    await wc.executeJavaScript('document.getElementById("context-menu").classList.add("hidden"); true');
    await wait(120);
    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'right', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'right', clickCount: 1 });
    await wait(350);
  };
  // 取某个元素的中心点，避免写死坐标
  const centerOf = (sel) => wc.executeJavaScript(
    '(() => { const e = document.querySelector(' + JSON.stringify(sel) + ');' +
    ' if (!e) return null; const r = e.getBoundingClientRect();' +
    ' return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.round(r.width), h: Math.round(r.height) }; })()'
  );

  const expect = async (label, point, shouldShow) => {
    await rightClick(point.x, point.y);
    const shown = await menuShown();
    cases.push({ label, point, shown });
    const word = shouldShow ? '应弹出' : '不应弹出';
    exp(shown === shouldShow, label + '：浏览器右键菜单' + word + '，实际 ' + (shown ? '弹出了' : '没弹出'));
  };

  const panelMsg = await centerOf('.ag-messages');
  const panelBtn = await centerOf('.ag-toolbar .ag-btn');
  const panelInput = await centerOf('.ag-composer textarea');
  const toolbar = await centerOf('.toolbar');
  const webview = await centerOf('#webview-container');
  const tabBar = await centerOf('#tab-bar');

  if (panelMsg) await expect('左侧面板消息区', panelMsg, false);
  if (panelBtn) await expect('左侧面板按钮（新建）', panelBtn, false);
  if (panelInput) await expect('左侧面板输入框', panelInput, false);
  if (toolbar) await expect('右侧工具栏', toolbar, true);
  if (webview) await expect('右侧浏览器（网页区）', webview, true);
  if (tabBar) await expect('右侧标签栏', tabBar, true);

  fs.writeFileSync(OUT, JSON.stringify({ pass: fails.length === 0, fails, cases }, null, 2));
  app.exit(0);
}).catch((e) => {
  try { fs.writeFileSync(OUT, JSON.stringify({ pass: false, fails: [String(e && e.stack || e)] })); } catch (_) {}
  app.exit(1);
});
