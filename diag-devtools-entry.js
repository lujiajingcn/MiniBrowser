'use strict';

/**
 * 诊断：开发者工具入口收敛后的回归检查。
 *
 * 背景：原先主工具栏有一个常驻「开发者工具」按钮（打开应用宿主 DevTools），
 * 网页右键菜单里还有「应用」「当前网页」两项、选中文字菜单再重复一项，
 * 对普通用户是噪声。现在的约定：
 *   - 主工具栏不再有 #devtools 按钮（开发工具不是普通浏览动作，也少占一个工具栏位置）
 *   - 网页右键菜单只保留「开发者工具（当前网页）」一项
 *   - 选中文字菜单不再出现开发者工具（页面菜单已有）
 *   - 应用（宿主）开发者工具只在快捷键 Ctrl+Shift+J 上保留
 *   - F12 / Ctrl+Shift+I 打开当前网页 DevTools
 *   - 网页内按这些键经 webview-preload → mb-shortcut 转发到宿主后同样生效
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron --disable-gpu --no-sandbox diag-devtools-entry.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');

app.setPath('userData', path.join(os.tmpdir(), 'minibrowser-diag-devtools-' + process.pid));

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 750,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      sandbox: false,
    },
  });
  const wc = win.webContents;
  await wc.loadURL('about:blank');
  await wc.executeJavaScript(`
    try {
      ['mb_transparent','mb_full_transparent','mb_frameless','mb_frameless2','mb_tabs']
        .forEach(k => localStorage.removeItem(k));
    } catch (e) {}
  `).catch(() => {});
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1800);

  // ---------- A. 工具栏不再有开发者工具按钮 ----------
  const hasBtn = await wc.executeJavaScript(
    "(function(){ return !!document.getElementById('devtools'); })()"
  );
  exp(hasBtn === false, 'A：主工具栏不应再有 #devtools 按钮');

  // ---------- B. 网页右键菜单只剩一个开发者工具入口 ----------
  await wc.executeJavaScript(`
    document.querySelector('.toolbar').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 60, button: 2 }));
  `);
  await wait(300);
  const pageLabels = JSON.parse(await wc.executeJavaScript(`
    JSON.stringify(Array.from(document.querySelectorAll('#context-menu-list li')).map(li => li.textContent))
  `));
  const pageDev = pageLabels.filter((t) => t.indexOf('开发者工具') >= 0);
  log.push(['网页右键菜单-开发者工具项', JSON.stringify(pageDev)]);
  exp(pageDev.length === 1, 'B：网页右键菜单应只有 1 个开发者工具入口，实际 ' + pageDev.length + ' 个');
  exp(pageDev[0] === '开发者工具（当前网页）',
    'B：唯一入口应为「开发者工具（当前网页）」，实际「' + pageDev[0] + '」');
  exp(!pageLabels.some((t) => t.indexOf('应用') >= 0 || t.indexOf('智能体日志') >= 0),
    'B：网页右键菜单不应再暴露「应用」开发者工具入口');

  // ---------- C. 选中文字菜单不再重复开发者工具 ----------
  const selLabels = JSON.parse(await wc.executeJavaScript(`
    (function(){
      showSelectionContextMenu(200, 200, {
        selection: 'hello world', pageUrl: 'https://example.com/', pageTitle: '示例'
      });
      return JSON.stringify(Array.from(document.querySelectorAll('#context-menu-list li')).map(li => li.textContent));
    })()
  `));
  log.push(['选中文字菜单-开发者工具项', JSON.stringify(selLabels.filter((t) => t.indexOf('开发者工具') >= 0))]);
  exp(!selLabels.some((t) => t.indexOf('开发者工具') >= 0),
    'C：选中文字菜单不应再出现开发者工具项');

  // ---------- D. 快捷键：F12 / Ctrl+Shift+I → 网页；Ctrl+Shift+J → 应用 ----------
  const shortcut = JSON.parse(await wc.executeJavaScript(`
    (function () {
      window.__devtoolsCalls = [];
      window.openPageDevTools = function () { window.__devtoolsCalls.push('page'); };
      window.openAppDevTools = function () { window.__devtoolsCalls.push('app'); };
      function press(init) {
        const ev = new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init));
        document.dispatchEvent(ev);
        return ev.defaultPrevented;
      }
      const d1 = press({ key: 'F12' });
      const d2 = press({ key: 'I', ctrlKey: true, shiftKey: true });
      const d3 = press({ key: 'J', ctrlKey: true, shiftKey: true });
      return JSON.stringify({ calls: window.__devtoolsCalls, prevented: [d1, d2, d3] });
    })()
  `));
  log.push(['宿主快捷键调用序列', JSON.stringify(shortcut)]);
  exp(shortcut.calls.length === 3 && shortcut.calls[0] === 'page' && shortcut.calls[1] === 'page' &&
    shortcut.calls[2] === 'app', 'D：F12→page、Ctrl+Shift+I→page、Ctrl+Shift+J→app，实际 ' + JSON.stringify(shortcut.calls));
  exp(shortcut.prevented.every(Boolean), 'D：三个快捷键都应 preventDefault，实际 ' + JSON.stringify(shortcut.prevented));

  // ---------- E. guest 转发的 mb-shortcut 通道同样生效 ----------
  const forwarded = JSON.parse(await wc.executeJavaScript(`
    (function () {
      const wv = document.querySelector('webview');
      if (!wv) return JSON.stringify({ ok: false });
      window.__devtoolsCalls = [];
      function send(payload) {
        const ev = new Event('ipc-message');
        ev.channel = 'mb-shortcut';
        ev.args = [payload];
        wv.dispatchEvent(ev);
      }
      send({ ctrl: false, shift: false, key: 'F12' });
      send({ ctrl: true, shift: true, key: 'I' });
      send({ ctrl: true, shift: true, key: 'J' });
      return JSON.stringify({ ok: true, calls: window.__devtoolsCalls });
    })()
  `));
  log.push(['guest 转发调用序列', JSON.stringify(forwarded)]);
  exp(forwarded.ok, 'E：应能找到 webview 元素');
  exp(forwarded.ok && JSON.stringify(forwarded.calls) === JSON.stringify(['page', 'page', 'app']),
    'E：guest 转发的 F12 / Ctrl+Shift+I / Ctrl+Shift+J 应分别为 page、page、app，实际 ' +
    JSON.stringify(forwarded.calls));

  console.log('\n======== 开发者工具入口收敛 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(26, ' ') + v));
  console.log('========================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：开发者工具入口收敛为右键菜单一项 + 浏览器惯用快捷键。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
