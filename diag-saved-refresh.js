'use strict';
/**
 * 回归诊断：观察打开存档后是否发生重复导航/刷新。
 *
 * 默认用系统下载目录里的样本；MB_DIAG_REAL=1 时改用程序同级 SavedPages/ 的真实存档。
 * 会注入与生产 main.js 相同的 applySavedPagePolicy，因此跑的就是真实策略。
 * 判定标准：10 秒内 did-navigate 次数应为 0~1，did-finish-load 应为 1。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe diag-saved-refresh.js
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.setPath('userData', path.join(os.tmpdir(), 'mb-refresh-diag-' + process.pid));
const OUT = path.join(app.getPath('userData'), 'result.json');
const DL = 'C:/Users/lujiajing/Downloads';
const REAL = 'E:/study_lujiajing/WorkSpace_MiniBrowser/MiniBrowser/SavedPages';
const USE_REAL = !!process.env.MB_DIAG_REAL;
const DIR = USE_REAL ? REAL : path.join(os.tmpdir(), 'mb-refresh-seeds-' + process.pid);
process.env.MB_SAVED_PAGES_DIR = DIR;
if (!USE_REAL) {
  fs.mkdirSync(DIR, { recursive: true });
  for (const n of [
    '136. 只出现一次的数字 - 力扣（LeetCode）.html',
    '向山向海、宝藏小城...... 盘点今年暑运这些热词-新华网.mhtml'
  ]) {
    try { fs.copyFileSync(path.join(DL, n), path.join(DIR, n)); } catch (_) {}
  }
}
function finish(o, code) { try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) {} setTimeout(() => app.exit(code || 0), 300); }
setTimeout(() => finish({ watchdog: true }, 5), 120000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const out = { cases: [] };
  const { setupSavedPages, applySavedPagePolicy } = require('./saved-pages');
  setupSavedPages();
  const guests = [];
  app.on('web-contents-created', (_e, c) => {
    // 与生产 main.js 完全相同的策略注入
    c.on('will-attach-webview', (_ev, wp, params) => applySavedPagePolicy(wp, params));
    if (c.getType() === 'webview') guests.push(c);
  });
  const win = new BrowserWindow({
    width: 1100, height: 760, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false
    }
  });
  const wc = win.webContents;
  await wc.loadURL('file:///' + path.join(__dirname, 'index.html').replace(/\\/g, '/'));
  await wait(1800);
  await wc.executeJavaScript("document.getElementById('saved-pages').click(); true");
  await wait(2000);

  const names = await wc.executeJavaScript(`
    Array.from(document.querySelectorAll('#saved-pages-list li.saved-page-item .sp-name')).map(x => x.textContent)
  `);
  out.names = names;

  for (let idx = 0; idx < Math.min(names.length, 2); idx++) {
    const before = guests.length;
    await wc.executeJavaScript(`(function(){
      var li = document.querySelectorAll('#saved-pages-list li.saved-page-item')[${idx}];
      li.click(); return true;
    })()`);
    let guest = null;
    for (let i = 0; i < 40 && !guest; i++) { await wait(200); if (guests.length > before) guest = guests[guests.length - 1]; }
    if (!guest) { out.cases.push({ name: names[idx], error: 'no guest' }); continue; }
    const events = [];
    const t0 = Date.now();
    const rec = (type) => (e) => {
      events.push({ t: Date.now() - t0, type, url: String((e && e.url) || '').slice(0, 240) });
    };
    guest.on('did-start-loading', rec('did-start-loading'));
    guest.on('did-navigate', rec('did-navigate'));
    guest.on('did-navigate-in-page', rec('did-navigate-in-page'));
    guest.on('will-navigate', rec('will-navigate'));
    guest.on('did-finish-load', rec('did-finish-load'));
    guest.on('did-fail-load', (...a) => events.push({ t: Date.now() - t0, type: 'did-fail-load', code: a[1], desc: a[2] }));
    guest.on('dom-ready', rec('dom-ready'));
    await wait(10000);
    // 关闭页面 JS 后，webview preload 是否仍能上报右键菜单（验证预加载未被一并关掉）
    let preloadMsg = '';
    guest.on('ipc-message', (e) => { if (e.channel === 'mb-context-menu') preloadMsg = e.channel; });
    try {
      guest.sendInputEvent({ type: 'mouseDown', x: 300, y: 300, button: 'right', clickCount: 1 });
      await wait(600);
    } catch (e) { preloadMsg = 'input-error: ' + String(e); }
    out.cases.push({
      preloadContextMenu: preloadMsg,
      name: names[idx],
      url: guest.getURL(),
      eventCount: events.length,
      startLoading: events.filter((e) => e.type === 'did-start-loading').length,
      navigates: events.filter((e) => e.type === 'did-navigate').length,
      finishes: events.filter((e) => e.type === 'did-finish-load').length,
      events: events.slice(0, 40)
    });
  }
  finish(out, 0);
}
app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e) }, 1));
