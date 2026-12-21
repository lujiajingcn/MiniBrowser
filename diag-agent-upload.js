'use strict';

/**
 * upload_file 端到端诊断（Electron）。
 *
 * 覆盖「把本地文件挂到网页的文件输入框」这条链路：
 *  1. 主进程 mb-agent-doc-command → preload → agent-panel → renderer.js mbDocCommand
 *     → window.electronAPI.agentUploadFile → 主进程 CDP DOM.setFileInputFiles；
 *  2. 页面真的收到了文件：input.files[0].name / .size 正确，且 change 事件被触发
 *     （这正是 guest 里用 DataTransfer 注入做不到的那一步）；
 *  3. 失败路径如实回传：文件不存在、selector 匹配不到，都必须 ok:false 而不是假装成功。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-agent-upload.js
 * 结果：%TEMP%/mb-agent-upload-diag/result.json
 */

const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-agent-upload-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const UPLOAD_FILE = path.join(OUT_DIR, 'minibrowser-shot.png');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);

// 1×1 透明 PNG：用来验证「网页拿到的就是这个文件」
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = { at: new Date().toISOString(), checks: [], errors: [], pass: false };
function check(name, cond, detail) {
  result.checks.push({ name, ok: !!cond, detail: detail || '' });
  if (!cond) result.errors.push(name + (detail ? ' — ' + detail : ''));
}
function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 90000);

app.whenReady().then(async () => {
  try {
    try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(UPLOAD_FILE, Buffer.from(PNG_BASE64, 'base64'));
    cp.registerHandler(protocol);
    require('./agent-core.js').setupAgent();
    // 渲染层启动时问的「新窗口启动参数」：真实 app 由 main.js 注册，诊断里给个空实现免得刷错误。
    ipcMain.handle('mb-take-window-launch', () => null);

    let guest = null;
    app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

    const win = new BrowserWindow({
      width: 1000, height: 720, show: false,
      webPreferences: {
        webviewTag: true,
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
        backgroundThrottling: false
      }
    });
    const js = (code) => win.webContents.executeJavaScript(code);

    function roundTrip(args) {
      return new Promise((resolve) => {
        const token = 'diag-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
        const onResp = (_e, payload) => {
          if (!payload || payload.token !== token) return;
          ipcMain.removeListener('mb-agent-doc-command-response', onResp);
          clearTimeout(timer);
          resolve(payload.payload);
        };
        const timer = setTimeout(() => {
          ipcMain.removeListener('mb-agent-doc-command-response', onResp);
          resolve({ ok: false, error: '往返超时' });
        }, 15000);
        ipcMain.on('mb-agent-doc-command-response', onResp);
        win.webContents.send('mb-agent-doc-command', { token, args });
      });
    }

    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1500);

    // 建一个带文件输入框的页面（模拟微博的图片上传框）
    await js("createTab('data:text/html;charset=utf-8,' + " + JSON.stringify(encodeURIComponent('<!doctype html><html><body></body></html>')) + "); true");
    for (let i = 0; i < 50 && !guest; i++) await sleep(200);
    await sleep(700);
    await guest.executeJavaScript([
      'document.body.innerHTML = ',
      JSON.stringify('<input type="file" id="pick"><div id="state">未选择</div>'),
      '; window.__picked = "";',
      'document.getElementById("pick").addEventListener("change", function(){',
      '  window.__picked = this.files && this.files[0] ? this.files[0].name : "";',
      '  document.getElementById("state").textContent = window.__picked;',
      '});',
      'true'
    ].join(''));
    const hasInput = await js('(function(){var wv=activeWebview();return wv?wv.executeJavaScript(\'!!document.getElementById("pick")\'):Promise.resolve(false);})()');
    check('测试页面已就绪（存在 file input）', hasInput === true, String(hasInput));

    // 正常路径：把 PNG 挂到输入框
    const up = await roundTrip({
      action: 'upload_file', selector: '#pick', path: UPLOAD_FILE
    });
    check('upload_file 执行成功', !!(up && up.ok), JSON.stringify(up));

    await sleep(400);
    const picked = await guest.executeJavaScript('window.__picked');
    check('页面的 change 事件被触发（上传组件能收到文件）', picked === 'minibrowser-shot.png', String(picked));

    const files = await guest.executeJavaScript(
      '(function(){var el=document.getElementById("pick");' +
      'return el.files ? el.files.length + "|" + el.files[0].size : "none";})()'
    );
    check('input.files 里就是那个文件', /^1\|/.test(String(files)), String(files));

    const size = fs.statSync(UPLOAD_FILE).size;
    check('文件大小一致', String(files) === '1|' + size, String(files) + ' 期望 1|' + size);

    // 失败路径：文件不存在
    const miss = await roundTrip({
      action: 'upload_file', selector: '#pick', path: path.join(OUT_DIR, 'no-such-file.png')
    });
    check('文件不存在时如实报错', !!(miss && miss.ok === false && /不存在|不可读/.test(miss.error || '')), JSON.stringify(miss));

    // 失败路径：selector 匹配不到
    const noInput = await roundTrip({
      action: 'upload_file', selector: '#not-exist', path: UPLOAD_FILE
    });
    check('找不到输入框时如实报错', !!(noInput && noInput.ok === false && /找不到/.test(noInput.error || '')), JSON.stringify(noInput));

    result.pass = result.errors.length === 0;
  } catch (e) {
    result.errors.push('exception: ' + (e && e.stack || String(e)));
  } finally {
    save();
    console.log('DIAG_AGENT_UPLOAD ' + JSON.stringify(result));
    app.exit(result.pass ? 0 : 1);
  }
});
