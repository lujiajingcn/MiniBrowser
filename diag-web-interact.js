'use strict';

/**
 * web_interact 渲染层端到端诊断（Electron，完全取消限制模式）。
 * 用 data URL 建标签并注入测试 DOM，验证 mbAgentHost.docCommand 的 web_interact 分支：
 *  1. click 按 selector 点击按钮，页面状态改变；
 *  2. js 读到 DOM 文本；
 *  3. fetch 全局可用（未被遮蔽）；
 *  4. async/Promise 返回值正确；
 *  5. JS 报错如实回传。
 * 不再有 host / 域名白名单门控。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-web-interact.js
 * 结果：%TEMP%/mb-web-interact-diag/result.json
 */

const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-web-interact-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);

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
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);
  require('./agent-core.js').setupAgent();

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
      }, 12000);
      ipcMain.on('mb-agent-doc-command-response', onResp);
      win.webContents.send('mb-agent-doc-command', { token, args });
    });
  }

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1500);

    // data URL 建标签，guest 起来后直接注入测试 DOM。
    await js(`createTab('data:text/html;charset=utf-8,' + ${JSON.stringify(encodeURIComponent('<!doctype html><html><body></body></html>'))}); true`);
    for (let i = 0; i < 50 && !guest; i++) await sleep(200);
    await sleep(700);
    await guest.executeJavaScript([
      'document.body.innerHTML = ',
      JSON.stringify('<h1 id="title">原微博正文</h1><button id="del">删除</button>'),
      '; window.__n = 0;',
      'document.getElementById("del").addEventListener("click", function(){ window.__n++; this.textContent="已删除"; });',
      'true'
    ].join(''));
    const hasDom = await js(`(function(){var wv=activeWebview();return wv?wv.executeJavaScript('!!document.getElementById("del")'):Promise.resolve(false);})()`);
    check('测试 DOM 已加载', hasDom === true, String(hasDom));

    // 无限制模式：不再传 expectHost / domains，任何页面都直接执行。
    const clickRes = await roundTrip({
      action: 'web_interact', interact: { action: 'click', selector: '#del', reason: '删除测试按钮' }
    });
    check('click 执行并改变页面状态', clickRes && clickRes.ok && /已删除/.test(clickRes.text || ''), JSON.stringify(clickRes));
    const nClick = await guest.executeJavaScript('window.__n');
    check('click 触发真实事件（__n=1）', nClick === 1, String(nClick));

    const jsRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'document.getElementById("title").textContent' }
    });
    check('js 读取 DOM 文本', jsRes && jsRes.ok && jsRes.value === '原微博正文', JSON.stringify(jsRes));

    // 多语句代码：模型平时就是这么写的（var 声明 + 赋值 + return）。
    // 旧实现把代码包成 `return (代码)`，多语句直接解析不了，还报成「页面可能已跳转」，
    // 模型会误以为页面上下文被限制、放弃用 DOM 检查页面状态（微博那次就是这么卡住的）。
    const multiRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'var t = document.getElementById("title"); var n = t.textContent; return n;' }
    });
    check('js 支持多语句（var + return）', multiRes && multiRes.ok && multiRes.value === '原微博正文', JSON.stringify(multiRes));

    const stmtRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'var a = 1; var b = 2; return a + b;' }
    });
    check('js 多语句可返回计算结果', stmtRes && stmtRes.ok && stmtRes.value === 3, JSON.stringify(stmtRes));

    // 表达式结尾多一个分号：仍应取到值
    const semiRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'document.getElementById("title").textContent;' }
    });
    check('js 表达式结尾带分号仍能取到值', semiRes && semiRes.ok && semiRes.value === '原微博正文', JSON.stringify(semiRes));

    // 真正的语法错误：要如实说是「代码没解析成脚本」，而不是「页面可能已跳转」
    const badRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'var = ;' }
    });
    check('语法错误如实报为「代码没解析成可执行脚本」',
      badRes && badRes.ok === false && /没能解析成可执行脚本/.test(badRes.error || ''), JSON.stringify(badRes));

    const fetchRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'typeof fetch' }
    });
    check('fetch 全局可用（未被遮蔽）', fetchRes && fetchRes.ok && fetchRes.value === 'function', JSON.stringify(fetchRes));

    const asyncRes = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: '(async()=>{ await new Promise(r=>setTimeout(r,20)); return 42; })()' }
    });
    check('async/Promise 返回值正确', asyncRes && asyncRes.ok && asyncRes.value === 42, JSON.stringify(asyncRes));

    // 注：localStorage 在 data: URL 的 opaque origin 下 Chromium 会禁止，
    // 这是页面语境限制而非工具限制，真实 http(s) 页面不受影响，故不在此断言。

    const jsErr = await roundTrip({
      action: 'web_interact', interact: { action: 'js', code: 'throw new Error("boom")' }
    });
    // Electron 的 executeJavaScript 在 guest 抛错时会经 IPC 返回 reject，
    // 产品代码把它转成 ok:false + 错误文本（可能含 GUEST_VIEW_MANAGER_CALL 或 boom）。
    // 关键断言：失败被如实回传，而不是吞掉或谎报成功。
    check('JS 报错如实回传（不吞错）', jsErr && jsErr.ok === false && /boom|Script failed|GUEST_VIEW/i.test(jsErr.error || ''), JSON.stringify(jsErr));

    result.pass = result.errors.length === 0;
  } catch (e) {
    result.errors.push('exception: ' + (e && e.stack || String(e)));
  } finally {
    save();
    console.log('DIAG_WEB_INTERACT ' + JSON.stringify(result));
    app.exit(result.pass ? 0 : 1);
  }
});
