'use strict';

/**
 * 诊断：「隐藏窗口」后是否给出恢复提示，点击通知能否把窗口恢复。
 *
 * 【要防的回归】
 * 右键菜单「隐藏窗口」会 setSkipTaskbar(true) + hide()，任务栏入口也消失。
 * 如果隐藏后没有任何提示，用户会以为程序已退出，也不知道再启动 exe 或
 * node show.js 能把窗口找回来。
 *
 * 验证：
 *   1 隐藏后主进程发出通知，标题/正文写明恢复方式（再次启动 / node show.js）
 *   2 连续隐藏两次只弹一条通知
 *   3 点击通知能把隐藏的窗口恢复显示
 *
 * 说明：这里把 Notification.prototype.show 替换成记录调用，避免诊断时真的弹系统通知；
 * Notification.isSupported 固定为 true，保证在无通知环境也能跑完这条链路。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron --disable-gpu --no-sandbox diag-hide-hint.js
 */

const { app, BrowserWindow, Notification } = require('electron');
const path = require('node:path');
const os = require('node:os');

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const exp = (c, m) => { if (!c) fails.push(m); };

// 独立 userData + 独立端口：不影响用户正在运行的实例
process.env.MB_USER_DATA_DIR = path.join(os.tmpdir(), 'minibrowser-diag-hide-hint');
process.env.MB_SHOW_PORT = '39342';

// 拦截通知：记录内容与实例，不真的弹系统通知
const notes = [];
Notification.isSupported = () => true;
Notification.prototype.show = function () {
  notes.push({ note: this, title: this.title, body: this.body });
};

require(path.join(ROOT, 'main.js'));

app.whenReady().then(async () => {
  let win = null;
  for (let i = 0; i < 40; i++) {
    await wait(250);
    const list = BrowserWindow.getAllWindows().filter((w) => !w.__mbSidebarCover);
    if (list.length) { win = list[0]; break; }
  }
  if (!win) { console.log('NO_WINDOW'); app.quit(); return; }
  await wait(2000);

  // ---------- 触发隐藏（从渲染层走真实 IPC，连发两次以验证去重） ----------
  const sent = await win.webContents.executeJavaScript(
    "(function(){ if(!window.electronAPI || !window.electronAPI.hideWindow) return false;" +
    " window.electronAPI.hideWindow(); window.electronAPI.hideWindow(); return true; })()"
  );
  exp(sent === true, '前置：渲染层应能调用 electronAPI.hideWindow');
  await wait(900);

  const hiddenVisible = win.isVisible();
  exp(hiddenVisible === false, '隐藏后窗口应不可见');
  exp(notes.length === 1, '隐藏后应发出一条恢复提示通知（连续隐藏两次只弹一条），实际 ' + notes.length);
  const n = notes[0] || { title: '', body: '' };
  exp(/隐藏/.test(n.title || ''), '通知标题应说明已隐藏，实际「' + n.title + '」');
  exp(/node show\.js/.test(n.body || ''), '通知正文应给出 node show.js 恢复方式，实际「' + n.body + '」');
  exp(/再次启动/.test(n.body || ''), '通知正文应给出「再次启动」恢复方式，实际「' + n.body + '」');

  // ---------- 点击通知恢复窗口 ----------
  if (notes[0] && notes[0].note) notes[0].note.emit('click');
  await wait(700);
  const restoredVisible = win.isVisible();
  exp(restoredVisible === true, '点击通知后窗口应恢复显示');

  console.log('\n======== 隐藏窗口恢复提示 验证 ========');
  console.log('  hideWindow IPC      ' + sent);
  console.log('  通知数量            ' + notes.length);
  console.log('  通知标题            ' + n.title);
  console.log('  通知正文            ' + n.body);
  console.log('  隐藏后 isVisible    ' + hiddenVisible);
  console.log('  点击后 isVisible    ' + restoredVisible);
  console.log('=======================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：隐藏后有恢复提示，点击通知可恢复窗口。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
