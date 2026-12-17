'use strict';
/**
 * 回归诊断：千问风控（HTTP 200 + FAIL_SYS_USER_VALIDATE / 滑块验证）能在应用内完成验证并继续。
 *
 * 两个用例都走真实 webChat.send 链路：
 *  1) hook-risk：聊天 POST 返回 HTTP 200 + bxpunish:1 + FAIL_SYS_USER_VALIDATE；
 *  2) dom-captcha：聊天 POST 被安全 SDK 接管（Promise 不 settle，hook 看不到响应），
 *     页面只出现 _____tmd_____/punish 的滑块 iframe —— 真实二次发送时的故障形态。
 * 两条都必须把隐藏 webview 临时显示成带说明栏的安全验证遮罩；模拟滑块验证
 * 通过（iframe 消失）后，自动继续原轮询并拿到回答，遮罩关闭、webview 恢复隐藏，
 * 且只提交一次。另验证点「取消验证」能收场、不会自动重试。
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

  const overlayState = () => js(
    "(function(){" +
    "var o=document.getElementById('mb-web-verify-overlay');" +
    "var b=document.getElementById('mb-web-verify-bar');" +
    "var w=document.querySelector('webview.agent-hidden-webview');" +
    "var cs=w?getComputedStyle(w):null;var r=w?w.getBoundingClientRect():null;" +
    "return {shown:!!o,barText:b?b.textContent:'',opacity:cs?cs.opacity:''," +
    "pointerEvents:cs?cs.pointerEvents:'',left:cs?cs.left:'',display:cs?cs.display:''," +
    "rect:r?{w:Math.round(r.width),h:Math.round(r.height)}:null};" +
    "})()"
  );
  const startSend = (text) => js(
    "(function(){window.__riskRes=null;window.mbAgentHost.webChat.send('qwen'," +
    JSON.stringify(text) +
    ",{}).then(function(t){window.__riskRes={ok:true,text:String(t||''),at:Date.now()};}," +
    "function(e){window.__riskRes={ok:false,error:String(e&&e.message||e),at:Date.now()};});return true;})()"
  );
  const waitForOverlay = async (ms) => {
    const t = Date.now();
    let st = null;
    while (Date.now() - t < (ms || 12000)) {
      st = await overlayState();
      if (st && st.shown) return st;
      await wait(150);
    }
    return st;
  };
  const waitForResult = async (ms) => {
    const t = Date.now();
    let r = null;
    while (Date.now() - t < (ms || 30000)) {
      r = await js('window.__riskRes || null');
      if (r) return r;
      await wait(200);
    }
    return r;
  };
  const guestEval = (expr) => js(
    "(async function(){var w=document.querySelector('webview.agent-hidden-webview');" +
    "if(!w)return null;try{return await w.executeJavaScript(" + JSON.stringify(expr) + ",true);}" +
    "catch(e){return {__err:String(e&&e.message||e)};}})()"
  );
  const CAPTCHA_EXPR =
    "(function(){var fs=document.querySelectorAll('iframe');for(var i=0;i<fs.length;i++){" +
    "if(/_____tmd_____|action=captcha/.test(String(fs[i].src||'')))return true;}return false;})()";
  const waitForGuestCaptcha = async (ms) => {
    const t = Date.now();
    while (Date.now() - t < (ms || 6000)) {
      if (await guestEval(CAPTCHA_EXPR) === true) return true;
      await wait(150);
    }
    return false;
  };
  const SOLVE_EXPR =
    "(function(){var fs=document.querySelectorAll('iframe');" +
    // 真机验证通过后 iframe 往往只是被隐藏，DOM 里仍残留同一 src；不能用删除来掩盖。
    "for(var i=0;i<fs.length;i++){try{if(/_____tmd_____|action=captcha/.test(String(fs[i].src||'')))fs[i].style.display='none';}catch(e){}}" +
    "var box=document.createElement('div');box.className='qk-markdown';box.textContent='验证后回答';document.body.appendChild(box);return true;})()";

  const runVerifiedCase = async (label, page, text) => {
    await point(base + '/' + page);
    serverPostCount = 0;
    const t0 = Date.now();
    await startSend(text);
    const ov = await waitForOverlay(12000);
    check(label + '：出现带说明的安全验证遮罩',
      !!(ov && ov.shown && /需要完成安全验证/.test(ov.barText) && /按住滑块/.test(ov.barText)),
      JSON.stringify(ov));
    check(label + '：承载验证的同一个 webview 已显示到屏幕内',
      !!(ov && ov.opacity === '1' && ov.pointerEvents === 'auto' && ov.rect && ov.rect.w >= 300 && ov.rect.h >= 220),
      JSON.stringify(ov));
    const hadCaptcha = await waitForGuestCaptcha(6000);
    check(label + '：隐藏页里确实存在滑块 iframe', hadCaptcha === true, 'captcha=' + hadCaptcha);
    if (label === 'hook-risk') {
      // 留一张验证遮罩截图（人工目视/诊断用，不影响断言）。
      try {
        await wait(300);
        const shot = await win.webContents.capturePage();
        fs.writeFileSync(path.join(os.tmpdir(), 'mb-qwen-verify-overlay.png'), shot.toPNG());
      } catch (_) { /* 截图失败不影响诊断 */ }
    }
    await guestEval(SOLVE_EXPR);
    const res = await waitForResult(30000);
    const cost = Date.now() - t0;
    check(label + '：验证通过后自动继续并拿到原请求的回答',
      !!(res && res.ok && String(res.text || '').indexOf('验证后回答') >= 0),
      JSON.stringify(res) + ' cost=' + cost);
    const after = await overlayState();
    check(label + '：遮罩关闭且 webview 恢复正常隐藏',
      !after.shown && after.opacity === '0' && after.left === '-10000px' && after.pointerEvents === 'none',
      JSON.stringify(after));
    check(label + '：全程只提交一次，不自动刷新重发', serverPostCount === 1, 'posts=' + serverPostCount);
    return { ov, res, cost };
  };

  // 1. 网络 hook 直接看到 HTTP 200 风控 JSON。
  const hookCase = await runVerifiedCase('hook-risk', 'hookrisk.html', '风控响应测试');
  // 2. hook 看不到响应，只靠页面滑块 iframe 识别（真实千问第二次发送的形态）。
  const domCase = await runVerifiedCase('dom-captcha', 'domcaptcha.html', '滑块 DOM 测试');

  // 3. 用户点「取消验证」：立即收场、遮罩关闭、不会自动重发；失败快照仍可排查。
  await point(base + '/domcaptcha.html');
  serverPostCount = 0;
  await startSend('取消验证测试');
  await waitForOverlay(12000);
  await waitForGuestCaptcha(6000);
  const cancelledClick = await js(
    "(function(){var b=document.querySelector('#mb-web-verify-bar button');if(!b)return false;b.click();return true;})()"
  );
  const cancelRes = await waitForResult(10000);
  const afterCancel = await overlayState();
  check('取消验证：按钮生效且明确说明消息没有送出',
    !!(cancelledClick && cancelRes && !cancelRes.ok && /已取消安全验证/.test(cancelRes.error) && /没有送出/.test(cancelRes.error)),
    JSON.stringify(cancelRes));
  check('取消验证：遮罩关闭、webview 恢复隐藏、不会自动重发',
    !!(!afterCancel.shown && afterCancel.opacity === '0' && afterCancel.pointerEvents === 'none' && serverPostCount === 1),
    JSON.stringify({ afterCancel, posts: serverPostCount }));
  let log = '';
  try { log = fs.readFileSync(path.join(UD, 'logs', 'web-page.log'), 'utf8'); } catch (_) { /* ignore */ }
  check('取消验证：失败快照落盘含 stage=risk 与 risk/captcha 字段',
    log.indexOf('"stage": "risk"') >= 0 && log.indexOf('"risk"') >= 0 && log.indexOf('"captcha"') >= 0,
    log.slice(-300));

  try { server.close(); } catch (_) { /* ignore */ }
  finish({
    ok: out.fails.length === 0,
    ...out,
    costs: { hookCost: hookCase.cost, domCost: domCase.cost }
  });
}

app.whenReady().then(() => main()).catch((e) => finish({ ok: false, fails: ['fatal'], error: String((e && e.stack) || e) }));
