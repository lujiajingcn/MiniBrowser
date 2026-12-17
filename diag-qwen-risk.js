'use strict';
/**
 * 回归诊断：千问风控（HTTP 200 + FAIL_SYS_USER_VALIDATE / 滑块验证）不能干等 4 分钟。
 *
 * 两个用例都走真实 webChat.send 链路：
 *  1) hook-risk：聊天 POST 返回 HTTP 200 + bxpunish:1 + FAIL_SYS_USER_VALIDATE；
 *  2) dom-captcha：聊天 POST 被安全 SDK 接管（Promise 不 settle，hook 看不到响应），
 *     页面只出现 _____tmd_____/punish 的滑块 iframe —— 真实二次发送时的故障形态。
 * 两条都必须在几秒内报「安全验证」并只提交一次；不能自动刷新/重发。
 *
 * 运行：node start.js diag-qwen-risk.js
 * 结果：%TEMP%\mb-diag-qwen-risk.json
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  console.error('请用 electron 启动诊断（不要继承 ELECTRON_RUN_AS_NODE=1）');
  process.exit(2);
}

const APP = __dirname;
const UD = path.join(os.tmpdir(), 'mb-diag-qwen-risk-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-qwen-risk.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.setPath('userData', UD);
ipcMain.handle('mb-webchat-diagnostic', async (_e, snap) => {
  try {
    const dir = path.join(UD, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'web-page.log'),
      '\n---- ' + new Date().toISOString() + ' ----\n' + JSON.stringify(snap == null ? {} : snap, null, 2) + '\n',
      'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 250);
}
setTimeout(() => finish({ ok: false, timeout: true, fails: ['watchdog'] }), 90000);

let serverPostCount = 0;

const HOOK_RISK_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock Qwen hook risk</title></head>
<body>
  <div class="composer">
    <textarea placeholder="向千问提问" style="width:600px;height:60px"></textarea>
    <button aria-label="发送消息" onclick="send()">发送</button>
  </div>
  <script>
    function send() {
      var ta = document.querySelector('textarea');
      var q = ta.value; ta.value = '';
      fetch('/api/v2/chat?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: q }).then(function (res) {
        return res.json();
      }).then(function (j) {
        if (j && j.ret && j.ret[0] === 'FAIL_SYS_USER_VALIDATE') {
          var f = document.createElement('iframe');
          f.src = 'https://chat2.qianwen.com//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha';
          f.style.width = '420px'; f.style.height = '320px';
          document.body.appendChild(f);
        }
      });
    }
  <\/script>
</body></html>`;

// 严格复刻 12-17 真机第二次发送：请求已经 POST 出去，但安全 SDK 接管的
// Promise 永远不 settle（hook 的 net.status=null、last.text 为空），
// 页面只留下一个滑块 iframe。
const DOM_CAPTCHA_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock Qwen captcha</title></head>
<body>
  <div class="composer">
    <textarea placeholder="向千问提问" style="width:600px;height:60px"></textarea>
    <button aria-label="发送消息" onclick="send()">发送</button>
  </div>
  <script>
    function send() {
      var ta = document.querySelector('textarea');
      var q = ta.value; ta.value = '';
      // 服务端本用例故意不响应；真实千问此时是 200 + 验证码，hook 同样看不到响应。
      fetch('/api/v2/chat-hang?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: q });
      var f = document.createElement('iframe');
      f.src = 'https://chat2.qianwen.com//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha';
      f.style.width = '420px'; f.style.height = '320px';
      document.body.appendChild(f);
    }
  <\/script>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url.indexOf('/api/v2/chat-hang') >= 0) {
        serverPostCount++;
        return; // 永不响应
      }
      if (req.url.indexOf('/api/v2/chat') >= 0) {
        serverPostCount++;
        req.resume();
        res.setHeader('Content-Type', 'application/json;charset=UTF-8');
        res.setHeader('bxpunish', '1');
        res.end(JSON.stringify({
          ret: ['FAIL_SYS_USER_VALIDATE', 'RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试'],
          data: { url: 'https://chat2.qianwen.com:443//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha' }
        }));
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url.indexOf('domcaptcha') >= 0) res.end(DOM_CAPTCHA_PAGE);
      else res.end(HOOK_RISK_PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  const { setupAgent } = require(path.join(APP, 'agent-core.js'));
  setupAgent();
  const { server, port } = await startServer();
  const base = 'http://127.0.0.1:' + port;
  const win = new BrowserWindow({
    width: 1100, height: 760, show: false,
    webPreferences: {
      preload: path.join(APP, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);
  await win.webContents.loadFile(path.join(APP, 'index.html'));
  await wait(1500);

  const out = { cases: [], fails: [] };
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 300) });
    if (!ok) out.fails.push(name);
  };

  const point = (url) => js("(function(){var p=window.MBWebProviders.listProviders().find(function(x){return x.id==='qwen';});" +
    "p.url=" + JSON.stringify(url) + ";p.domain='127.0.0.1';return p.url;})()");

  // 1. 网络 hook 直接看到 HTTP 200 风控 JSON。
  await point(base + '/hookrisk.html');
  let sentAt = Date.now();
  const hookRes = await js("window.mbAgentHost.webChat.send('qwen','风控响应测试',{})" +
    ".then(function(t){return {ok:true,text:String(t||'')};},function(e){return {ok:false,error:String(e&&e.message||e)};})");
  const hookCost = Date.now() - sentAt;
  check('hook-risk：几秒内报错而非等 4 分钟', !!(hookRes && !hookRes.ok && hookCost < 12000), JSON.stringify(hookRes) + ' cost=' + hookCost);
  check('hook-risk：错误说明是安全验证且消息没有送出',
    !!(hookRes && /安全验证/.test(hookRes.error) && /没有送出/.test(hookRes.error)), hookRes && hookRes.error);
  check('hook-risk：错误带上服务端原因', !!(hookRes && /被挤爆啦/.test(hookRes.error)), hookRes && hookRes.error);
  check('hook-risk：只提交一次，不自动刷新重发', serverPostCount === 1, 'posts=' + serverPostCount);

  // 2. hook 看不到响应，只靠页面滑块 iframe 识别（真实千问第二次发送的形态）。
  await point(base + '/domcaptcha.html');
  serverPostCount = 0;
  sentAt = Date.now();
  const domRes = await js("window.mbAgentHost.webChat.send('qwen','滑块 DOM 测试',{})" +
    ".then(function(t){return {ok:true,text:String(t||'')};},function(e){return {ok:false,error:String(e&&e.message||e)};})");
  const domCost = Date.now() - sentAt;
  check('dom-captcha：只靠页面滑块 iframe 也能几秒内报错',
    !!(domRes && !domRes.ok && domCost < 12000 && /安全验证/.test(domRes.error)),
    JSON.stringify(domRes) + ' cost=' + domCost);
  check('dom-captcha：不自动刷新重发', serverPostCount === 1, 'posts=' + serverPostCount);

  // 3. 失败快照必须带风控 / 滑块证据，便于之后排查。
  let log = '';
  try { log = fs.readFileSync(path.join(UD, 'logs', 'web-page.log'), 'utf8'); } catch (_) { /* ignore */ }
  check('失败快照落盘含 stage=risk 与 risk/captcha 字段',
    log.indexOf('"stage": "risk"') >= 0 && log.indexOf('"risk"') >= 0 && log.indexOf('"captcha"') >= 0,
    log.slice(-300));

  try { server.close(); } catch (_) { /* ignore */ }
  finish({ ok: out.fails.length === 0, ...out, costs: { hookCost, domCost } });
}

app.whenReady().then(() => main()).catch((e) => finish({ ok: false, fails: ['fatal'], error: String((e && e.stack) || e) }));
