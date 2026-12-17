'use strict';
/**
 * 回归诊断：网页端登录模式的完整链路（隐藏 webview → 填问题 → 点发送 → 轮询回答）。
 *
 * 用本地 HTTP 服务伪造一个「像 DeepSeek 的聊天页」，再把 provider 地址指过去。
 * 结果写入 %TEMP%\mb-diag-agent-web-chat.json
 */
const { app, BrowserWindow, ipcMain, webContents, clipboard } = require('electron');

// 诊断只加载 agent-core，不加载 main.js，这里按 main.js 的实现补上两个「真实输入」通道，
// 否则渲染层拿不到 webviewPaste / webviewKey，千问形态的用例就走不到真实按键兜底。
// 注意：mb-webview-paste 必须和 main.js 的同名 handler 保持一致（真实点击 + type 模式），
// 否则诊断测出来的路径和真机不一致。
ipcMain.handle('mb-webview-paste', async (_e, webContentsId, text, mode) => {
  const wc = webContents.fromId(Number(webContentsId) || 0);
  if (!wc || wc.isDestroyed()) return { ok: false, error: '目标页面不可用' };
  const value = String(text == null ? '' : text);
  if (!value) return { ok: false, error: '内容为空' };
  let how = String(mode || '');
  if (!how) {
    try {
      how = String((await wc.executeJavaScript('(window.__mbPasteMode || "paste")', true)) || 'paste');
    } catch (_) { how = 'paste'; }
  }
  try {
    wc.focus();
    try {
      const pt = await wc.executeJavaScript('(window.__mbEditorRect || null)', true);
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    } catch (_) { /* 点不到就照常粘贴 */ }
    if (how === 'type') {
      try {
        await wc.executeJavaScript(
          '(function(){var e=document.activeElement;' +
          'if(!e||!e.isContentEditable)return false;' +
          'var s=getSelection();if(!s)return false;' +
          'var r=document.createRange();r.selectNodeContents(e);' +
          's.removeAllRanges();s.addRange(r);return true;})()', true);
      } catch (_) { /* 忽略 */ }
      await wc.insertText(value);
      return { ok: true, via: 'type' };
    }
    clipboard.writeText(value);
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control' });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    return { ok: true, via: 'paste' };
  } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
});
ipcMain.handle('mb-webview-key', async (_e, webContentsId, keyCode) => {
  const wc = webContents.fromId(Number(webContentsId) || 0);
  if (!wc || wc.isDestroyed()) return { ok: false, error: '目标页面不可用' };
  try {
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: String(keyCode || 'Return') });
    wc.sendInputEvent({ type: 'keyUp', keyCode: String(keyCode || 'Return') });
    return { ok: true };
  } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
});
// 真实页面快照的落盘通道：诊断不加载 main.js，这里按 main.js 的实现补上，
// 否则渲染层拿不到 webChatDiagnostic，失败时就留不下快照。
ipcMain.handle('mb-webchat-diagnostic', async (_e, snap) => {
  try {
    const dir = require('node:path').join(app.getPath('userData'), 'logs');
    require('node:fs').mkdirSync(dir, { recursive: true });
    require('node:fs').appendFileSync(require('node:path').join(dir, 'web-page.log'),
      '\n---- ' + new Date().toISOString() + ' ----\n' + JSON.stringify(snap == null ? {} : snap, null, 2) + '\n', 'utf8');
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
const APP = 'E:\\study_lujiajing\\WorkSpace_MiniBrowser\\MiniBrowser';
const { setupAgent } = require(APP + '\\agent-core');
setupAgent();
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const UD = path.join(os.tmpdir(), 'mb-diag-agentwebchat-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-web-chat.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-web-chat.log');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try { fs.appendFileSync(LOG, msg + '\n', 'utf8'); } catch (_) { /* ignore */ }
}
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  log('finish ' + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}
log('script loaded ' + new Date().toISOString());
// H / I / K 三题各要等约 50 秒的提前报错，L 还有一次完整发送 + M 的请求下落验证，
// 看门狗放宽到 9 分钟（真出问题也要能报出来，而不是无声挂死）。
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 540000);

const CHAT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock DeepSeek</title></head>
<body>
  <div id="log"></div>
  <div class="composer">
    <textarea placeholder="给 DeepSeek 发消息" style="width:600px;height:60px"></textarea>
    <button aria-label="发送" onclick="send()">发送</button>
  </div>
  <script>
    function send() {
      var q = document.querySelector('textarea').value;
      var box = document.createElement('div');
      box.className = 'ds-markdown';
      box.textContent = '收到：' + q;
      document.getElementById('log').appendChild(box);
    }
  <\/script>
</body></html>`;

const LOGIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 登录页</title></head>
<body><button title="登录">登录</button></body></html>`;

// 「登录之前就加载好的页面」：地址不变，内容随登录状态变化。
// 隐藏会话页不会自己刷新，只有探测时主动重新加载才能看到新状态。
// 未登录形态照抄真实千问：输入框是 contenteditable，占位文案「向千问提问」，
// 页面上还有一个文案正好是「登录」的按钮。
// 千问新版输入区的形态：contenteditable 富文本输入框 + 一个没有可读文案、
// 只能靠图标辨认的发送按钮（探测脚本找不到它），并且只认真实回车。
const QWEN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 千问</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" class="icon-btn" disabled><svg width="16" height="16"></svg></button>
  </div>
  <div id="log"></div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    var model = '';
    function send() {
      if (!model.trim()) return;
      var box = document.createElement('div');
      box.className = 'ds-markdown';
      box.textContent = '收到：' + model;
      document.getElementById('log').appendChild(box);
      model = '';
      ed.textContent = '';
      btn.disabled = true;
    }
    ed.addEventListener('input', function () {
      model = ed.textContent || '';
      btn.disabled = !model.trim();
    });
    ed.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (!e.isTrusted) return; // 只认真实按键，合成 KeyboardEvent 一律忽略
      send();
    });
    btn.addEventListener('click', function () { send(); });
  <\/script>
</body></html>`;

// 发送按钮和回车都不做事、输入框永远留着文字：验证「消息没发出去」时立刻报错，而不是干等 4 分钟。
const NOSEND_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 不发送</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" class="icon-btn"><svg width="16" height="16"></svg></button>
  </div>
  <script>
    // 什么都不做：既不清空输入框，也不发请求。
  <\/script>
</body></html>`;

// Kimi 新版输入区形态（照抄真机）：div.chat-input-editor 富文本输入框 + 一个
// 「无 role、无 aria、无文案」的图标发送按钮 div.send-button-container。
// 禁用/可用/生成中全在 class 上：disabled（空输入）→ 正常 → stop（生成中）。
// 合成回车一律忽略（真机也这样），只认按钮点击或真实回车 —— 这样一旦发送按钮
// 识别不到，用例会明确失败，而不是靠回车兜底掩盖问题。
const KIMI_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock Kimi</title></head>
<body>
  <div class="composer">
    <div id="ed" class="chat-input-editor" contenteditable="true" role="textbox"
         data-placeholder="给 Kimi 发消息" style="width:600px;height:40px"></div>
    <div id="send" class="send-button-container disabled" style="width:36px;height:36px"><svg width="16" height="16"></svg></div>
  </div>
  <div id="log"></div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    function refresh() {
      btn.className = 'send-button-container' + (String(ed.textContent || '').trim() ? '' : ' disabled');
    }
    function send() {
      var q = String(ed.textContent || '').trim();
      if (!q) return;
      window.__sentVia = 'button';
      // 生成中：同一个按钮变成停止按钮（class 变 stop，仍然没有文案）
      btn.className = 'send-button-container stop';
      var box = document.createElement('div');
      box.className = 'markdown';
      box.textContent = '收到：' + q;
      setTimeout(function () {
        document.getElementById('log').appendChild(box);
        btn.className = 'send-button-container disabled';
      }, 900);
      ed.textContent = '';
    }
    ed.addEventListener('input', refresh);
    ed.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (!e.isTrusted) return; // 真机忽略合成按键，这里也一样
      window.__sentVia = 'enter';
      send();
    });
    btn.addEventListener('click', function () { send(); });
    refresh();
  <\/script>
</body></html>`;

// 回车 / 点击会清空输入框，但不发任何请求、也不产生回答：
// 验证「页面 45 秒内没有任何 POST」时提前报错。
const SILENT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 静默</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" class="icon-btn"><svg width="16" height="16"></svg></button>
  </div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    function clearIt() { ed.textContent = ''; }
    btn.addEventListener('click', clearIt);
    ed.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) clearIt(); });
  <\/script>
</body></html>`;

// Kimi 真机形态的「假发送」：点按钮会发一条埋点 POST（真机永远有遥测请求，seen 不会空），
// 但消息根本没提交 —— 输入框一直留着文字，也不会出现停止按钮。
// 验证埋点请求骗不过判死逻辑，仍要在 45 秒左右报「没发出去」，而不是干等 4 分钟。
const KIMI_DEAD_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock Kimi 假发送</title></head>
<body>
  <div class="composer">
    <div id="ed" class="chat-input-editor" contenteditable="true" role="textbox"
         data-placeholder="给 Kimi 发消息" style="width:600px;height:40px"></div>
    <div id="send" class="send-button-container disabled" style="width:36px;height:36px"><svg width="16" height="16"></svg></div>
  </div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    function refresh() {
      btn.className = 'send-button-container' + (String(ed.textContent || '').trim() ? '' : ' disabled');
    }
    function fakeSend() {
      var q = String(ed.textContent || '').trim();
      if (!q) return;
      // 只有埋点请求，没有真正的消息提交；输入框不清空，也没有 stop 态。
      fetch('/track?from=mock', { method: 'POST' });
      window.__fakeSent = (window.__fakeSent || 0) + 1;
    }
    ed.addEventListener('input', refresh);
    ed.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (!e.isTrusted) return; // 真机忽略合成按键，这里也一样
      fakeSend();
    });
    btn.addEventListener('click', function () { fakeSend(); });
    refresh();
  <\/script>
</body></html>`;

let statefulLoggedIn = false;
const STATEFUL_LOGGED_OUT = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 千问（未登录）</title></head>
<body>
  <div class="composer">
    <div contenteditable="true" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
  </div>
  <button title="登录">登录</button>
</body></html>`;

// 千问真机形态：占位符「\ufeff向千问提问」是编辑器里的一个真实文本节点。
// 空编辑器也会被读成「有内容」——发出去之后被误判成「输入框里还留着文字、没发出去」。
const QWEN_PH_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 千问（占位符）</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" class="icon-btn send-button" disabled><svg width="16" height="16"></svg></button>
  </div>
  <div id="log"></div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    var model = '';
    function realText() {
      // 占位符是装饰，真实内容里不算数（真机就是这种行为）
      var t = String(ed.textContent || '').replace(/[\\u200b\\u200c\\u200d\\u2060\\ufeff]/g, '');
      return t.replace('向千问提问', '');
    }
    function ensurePH() { if (!realText()) ed.textContent = '\\ufeff向千问提问'; }
    function send() {
      if (!model.trim()) return;
      var box = document.createElement('div');
      box.className = 'ds-markdown';
      box.textContent = '收到：' + model;
      document.getElementById('log').appendChild(box);
      model = '';
      ed.textContent = '';
      ensurePH();
      btn.disabled = true;
    }
    ed.addEventListener('input', function () {
      model = realText();
      btn.disabled = !model.trim();
    });
    btn.addEventListener('click', function () { send(); });
    ensurePH();
  <\/script>
</body></html>`;

// POST 下落证据页：点一下发三个请求 ——
//   会员接口（query 带 chat_client=h5，800ms 后回 200）：绝不能被当成聊天接口污染 raw；
//   真聊天接口 /api/v2/chat（带 query 立即回 SSE）：必须被识别并抓到回复；
//   语音接口（永远不回）：net 里必须记成「发出后无响应（status=null）」。
const HANG_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 请求下落</title></head>
<body>
  <button id="go">go</button>
  <script>
    document.getElementById('go').addEventListener('click', function () {
      try { fetch('/api/member/level/query?chat_client=h5', { method: 'POST', body: 'a' }); } catch (e) {}
      try { fetch('/api/v2/chat?biz_id=ai_qwen', { method: 'POST', body: 'b' }); } catch (e) {}
      try { fetch('/api/web/v1/user/voice/helper/query?chat_client=h5', { method: 'POST', body: 'c' }); } catch (e) {}
    });
  <\/script>
</body></html>`;

// 接口被网关挂起的聊天页（千问真机故障形态）：点发送会真的发一条聊天 POST，
// 但服务端永远不回（连响应头都拿不到）。页面会清空输入框 —— 所以「没发出去」的
// 判死逻辑不会触发，必须靠「发出后 45 秒无响应头」这条新规则识别。
const HANG_CHAT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 挂起聊天</title></head>
<body>
  <div class="composer">
    <textarea placeholder="给 DeepSeek 发消息" style="width:600px;height:60px"></textarea>
    <button aria-label="发送" onclick="send()">发送</button>
  </div>
  <script>
    function send() {
      var ta = document.querySelector('textarea');
      var q = ta.value;
      ta.value = '';
      try { fetch('/api/v2/chat/hang?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: q }); } catch (e) {}
    }
  <\/script>
</body></html>`;

// 固执首页页（千问首页新编辑器的真机故障形态)：第一次 input（真实粘贴）只进 DOM，
// 「框架」不认 —— 发送按钮仍禁用；第二次 input（execCommand 重填）才点亮。
// 验证 webChatFill 的 ready 检测 + 重填，以及发送轮询里的自救兜底。
const STUBBORN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 固执首页</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" aria-label="发送消息" data-session-switch-target="send-query" disabled><svg width="16" height="16"></svg></button>
  </div>
  <div id="log"></div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    var inputs = 0;
    var model = '';
    function realText() {
      var t = String(ed.textContent || '').replace(/[\\u200b\\u200c\\u200d\\u2060\\ufeff]/g, '');
      return t.replace('向千问提问', '');
    }
    function send() {
      if (!model.trim()) return;
      var box = document.createElement('div');
      box.className = 'ds-markdown';
      box.textContent = '收到：固执首页';
      document.getElementById('log').appendChild(box);
      model = '';
      ed.textContent = '';
      btn.disabled = true;
      inputs = 0;
      try { fetch('/api/v2/chat?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: 'go' }); } catch (e) {}
    }
    ed.addEventListener('input', function () {
      inputs++;
      model = realText();
      if (inputs >= 2) btn.disabled = !model.trim();
    });
    btn.addEventListener('click', function () { send(); });
  <\/script>
</body></html>`;

// 水合陷阱首页（千问首页新编辑器的真机故障形态，12-16/17 两轮实测复刻）：
//  - 真实粘贴（beforeinput insertFromPaste）：框架整个丢掉 —— DOM 有字、模型为空；
//  - execCommand('insertText')：浏览器实测只产生 input 事件、没有 beforeinput
//    （见 inspect-input-events 微实验），beforeinput 驱动的框架同样不认 ——
//    重填多少次按钮都禁用；
//  - webContents.insertText（输入法通道）：beforeinput(insertText, isTrusted)，
//    和真实打字一致 —— 框架认、按钮点亮。这是 fill 阶梯的最后一环。
const HYDRATE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 水合陷阱首页</title></head>
<body>
  <div class="composer">
    <div id="ed" contenteditable="true" role="textbox" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
    <button id="send" aria-label="发送消息" data-session-switch-target="send-query" disabled><svg width="16" height="16"></svg></button>
  </div>
  <div id="log"></div>
  <script>
    var ed = document.getElementById('ed');
    var btn = document.getElementById('send');
    var model = '';
    function realText() {
      var t = String(ed.textContent || '').replace(/[\\u200b\\u200c\\u200d\\u2060\\ufeff]/g, '');
      return t.replace('向千问提问', '');
    }
    function send() {
      if (!model.trim()) return;
      var box = document.createElement('div');
      box.className = 'ds-markdown';
      box.textContent = '收到：水合首页';
      document.getElementById('log').appendChild(box);
      model = '';
      ed.textContent = '';
      btn.disabled = true;
      try { fetch('/api/v2/chat?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: 'go' }); } catch (e) {}
    }
    ed.addEventListener('beforeinput', function (ev) {
      if (ev.inputType === 'insertFromPaste') return;   // 框架丢掉粘贴：模型不动
      if (ev.inputType === 'insertText') {
        setTimeout(function () { model = realText(); btn.disabled = !model.trim(); }, 0);
      }
    });
    btn.addEventListener('click', function () { send(); });
  <\/script>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      // 接口路由必须放在页面名路由前面：'/api/v2/chat?biz_id=ai_qwen' 里含有 'qwen'，
      // 先匹配页面名的话会被当成 qwen 页面返回 HTML（和千问真机 query 污染同款事故）。
      if (req.url.indexOf('/api/member/') >= 0) {
        // 故意慢于聊天接口：老代码里它的响应体会覆盖 state.raw（真机踩过的坑）
        setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":1,"voice_name":"沐阳"}'); }, 800);
        return;
      }
      if (req.url.indexOf('/api/v2/chat/hang') >= 0) {
        // 故意永不响应：模拟千问聊天接口被网关挂起（发出后连响应头都拿不到）。
        // 必须放在 '/api/v2/chat' 分支前面，否则会被 SSE 路由抢先回掉。
        return;
      }
      if (req.url.indexOf('/api/v2/chat') >= 0) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      if (req.url.indexOf('/api/web/v1/user/voice') >= 0) {
        // 故意不回：模拟千问聊天接口发出后一直没有响应
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url.indexOf('login') >= 0) res.end(LOGIN_PAGE);
      else if (req.url.indexOf('stateful') >= 0) res.end(statefulLoggedIn ? CHAT_PAGE : STATEFUL_LOGGED_OUT);
      // 注意 qwenph 包含 qwen，必须放在 qwen 分支前面
      else if (req.url.indexOf('qwenph') >= 0) res.end(QWEN_PH_PAGE);
      else if (req.url.indexOf('qwen') >= 0) res.end(QWEN_PAGE);
      else if (req.url.indexOf('hangposts') >= 0) res.end(HANG_PAGE);
      else if (req.url.indexOf('hangchat') >= 0) res.end(HANG_CHAT_PAGE);
      else if (req.url.indexOf('stubborn') >= 0) res.end(STUBBORN_PAGE);
      else if (req.url.indexOf('hydrate') >= 0) res.end(HYDRATE_PAGE);
      else if (req.url.indexOf('kimidead') >= 0) res.end(KIMI_DEAD_PAGE);
      else if (req.url.indexOf('kimi') >= 0) res.end(KIMI_PAGE);
      else if (req.url.indexOf('nosend') >= 0) res.end(NOSEND_PAGE);
      else if (req.url.indexOf('silent') >= 0) res.end(SILENT_PAGE);
      else res.end(CHAT_PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  app.setPath('userData', UD);
  const { server, port } = await startServer();
  const base = 'http://127.0.0.1:' + port;
  log('server ' + base);

  const win = new BrowserWindow({
    width: 1280, height: 860, show: true,
    webPreferences: {
      webviewTag: true,
      preload: APP + '\\preload.js',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.webContents.on('console-message', (_e, level, message, line, source) => {
    log('renderer console[' + level + '] ' + message + ' @' + source + ':' + line);
  });
  win.webContents.on('render-process-gone', (_e, d) => log('render-process-gone ' + JSON.stringify(d)));
  win.webContents.on('did-fail-load', (_e, code, desc) => log('host did-fail-load ' + code + ' ' + desc));
  await win.webContents.loadFile(APP + '\\index.html');
  log('step: index.html 已加载');
  await wait(2500);
  log('step: 等待结束');

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  // 带超时的执行：脚本挂住时要能报出卡在哪一步，而不是整脚本无声挂死。
  const jsT = (code, ms, tag) => Promise.race([
    js(code),
    new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), ms || 15000))
  ]).then((r) => { if (r && r.__timeout) log('  !! 超时: ' + tag); return r; });
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 300) });
    if (!ok) out.fails.push(name);
  };

  const point = (url) => js("(function(){" +
    "const list = window.MBWebProviders.listProviders();" +
    "const p = list.find(x=>x.id==='deepseek');" +
    "p.url = " + JSON.stringify(url) + ";" +
    "p.guest.inputSelectors = ['textarea'];" +
    "p.guest.answerSelectors = ['.ds-markdown'];" +
    "return true;})()");

  await jsT("(function(){return typeof window.MBWebProviders;})()", 8000, 'provider 模块');
  await point(base + '/chat.html');
  log('step: 已指向 mock 聊天页');

  // A0. 直接在 guest 里跑注入脚本，定位「发送 / 读回答」到底哪一步没生效
  const snippet = fs.readFileSync(path.join(__dirname, 'diag-agent-web-guest.js'), 'utf8')
    .replace(/__URL__/g, JSON.stringify(base + '/chat.html'));
  const guestTest = await js(snippet);
  log('step: guest 直测 ' + JSON.stringify(guestTest));
  check('guest 脚本能发出问题', guestTest && guestTest.sendRes && guestTest.sendRes.ok === true, JSON.stringify(guestTest && guestTest.sendRes));
  check('guest 脚本能读回回答', guestTest && guestTest.readRes && String(guestTest.readRes.text || '').indexOf('收到：直接调用') >= 0, JSON.stringify(guestTest && guestTest.readRes));

  // A. 登录态探测
  const probe = await js("window.mbAgentHost.webChat.probe('deepseek')");
  log('step: 探测 ' + JSON.stringify(probe));
  check('已登录页面探测为已登录', probe && probe.ok && probe.loggedIn === true, JSON.stringify(probe));

  // B/C. 面板完整链路
  await js("(function(){const s=document.querySelector('#sidebar-body .ag-mode-select');" +
    "s.value='web'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(600);
  await js("(function(){const t=document.querySelector('#sidebar-body textarea.ag-input[placeholder^=\"提问\"]');" +
    "const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;" +
    "setter.call(t,'你好'); t.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
  await wait(200);
  const clicked = await js("(function(){const b=document.querySelector('#sidebar-body .ag-send-btn');" +
    "if(b) b.click(); return b ? b.disabled : null;})()");
  log('step: 已点击发送 disabled=' + clicked);

  let answer = '';
  for (let i = 0; i < 20; i++) {
    await wait(600);
    answer = await js("(function(){const msgs=[...document.querySelectorAll('#sidebar-body .ag-msg.assistant .ag-msg-body')];" +
      "const last=msgs.length?msgs[msgs.length-1]:null;" +
      "return last ? last.textContent : '';})()");
    log('  poll ' + i + ': ' + JSON.stringify(answer));
    if (answer && answer.indexOf('你好') >= 0) break;
  }
  check('面板发问后收到网页端回答', answer.indexOf('你好') >= 0, JSON.stringify(answer).slice(0, 120));
  check('回答不是错误提示', answer.indexOf('失败') < 0 && answer.indexOf('未登录') < 0, JSON.stringify(answer));


  // C2. 回答收尾后会落盘到「历史对话」：等 onDone 跑完再检查
  // （DOM 通道要等够长的静默期才收尾，落盘发生在收尾之后，这里轮询等它）
  const sessDir = path.join(UD, 'AgentSessions');
  let sessFiles = [];
  for (let i = 0; i < 40; i++) {
    await wait(1000);
    sessFiles = fs.existsSync(sessDir) ? fs.readdirSync(sessDir).filter((f) => f.endsWith('.json')) : [];
    if (sessFiles.length) break;
  }
  let sessBody = '';
  for (const f of sessFiles) {
    try {
      const body = fs.readFileSync(path.join(sessDir, f), 'utf8');
      if (body.indexOf('收到') >= 0) { sessBody = body; break; }
      if (!sessBody) sessBody = body;
    } catch (e) { /* 忽略 */ }
  }
  check('网页端对话落盘到历史对话', sessFiles.length > 0, JSON.stringify(sessFiles));
  check('落盘内容含本轮问答', sessBody.indexOf('你好') >= 0 && sessBody.indexOf('收到') >= 0, sessBody.slice(0, 200));
  // 网页端对话必须标记为 web 来源，历史列表展示「网页端」徽标。
  let sessObj = null;
  try { sessObj = JSON.parse(sessBody); } catch (e) { /* ignore */ }
  check('会话文件来源标记为 web', sessObj && sessObj.source === 'web',
    sessObj ? String(sessObj.source) : sessBody.slice(0, 120));
  const listed = await js('window.electronAPI.agentSessionsList()');
  check('历史列表返回 source=web', Array.isArray(listed) && listed.length > 0 && listed[0].source === 'web',
    JSON.stringify(listed));
  const badge = await js("(function(){const b=document.querySelector('#sidebar-body .ag-history-item .ag-history-source');" +
    "return b ? { text: b.textContent.trim(), web: b.classList.contains('web') } : null;})()");
  check('历史项显示「网页端」来源徽标',
    badge && badge.text === '网页端' && badge.web, JSON.stringify(badge));
  out.shotSourceBadge = path.join(os.tmpdir(), 'mb-diag-agent-source-badge.png');
  try {
    await wait(300);
    const shot = await win.webContents.capturePage();
    fs.writeFileSync(out.shotSourceBadge, shot.toPNG());
  } catch (e) {
    out.shotError = String((e && e.message) || e);
  }

  // D. 未登录页面
  await point(base + '/login.html');
  log('step: 指向未登录页');
  const probe2 = await js("window.mbAgentHost.webChat.probe('deepseek')");
  log('step: 第二次探测 ' + JSON.stringify(probe2));
  check('未登录页面探测为未登录', probe2 && probe2.ok && probe2.loggedIn === false, JSON.stringify(probe2));
  const rejected = await js("window.mbAgentHost.webChat.send('deepseek','测试',{})" +
    ".then(()=>'', e=>String(e&&e.message||e))");
  log('step: 未登录发送结果 ' + JSON.stringify(rejected));
  check('未登录时发送被明确拒绝', String(rejected).indexOf('未登录') >= 0, JSON.stringify(rejected));

  // E. 隐藏页在「登录之前」就已加载：用户随后在可见标签页里登录，
  //    地址不变、内容变了 —— 再次检测必须重新加载隐藏页并识别为已登录。
  statefulLoggedIn = false;
  await point(base + '/stateful.html');
  const probe3 = await js("window.mbAgentHost.webChat.probe('deepseek')");
  log('step: 登录前探测 ' + JSON.stringify(probe3));
  check('登录前加载的页面探测为未登录', probe3 && probe3.ok && probe3.loggedIn === false, JSON.stringify(probe3));
  statefulLoggedIn = true;
  const probe4 = await js("window.mbAgentHost.webChat.probe('deepseek')");
  log('step: 登录后探测 ' + JSON.stringify(probe4));
  check('登录后再次检测应重新加载并识别为已登录', probe4 && probe4.ok && probe4.loggedIn === true, JSON.stringify(probe4));

  // F. 千问形态：找不到发送按钮时，合成回车不生效，必须补一个真实回车才发得出去。
  await point(base + '/qwen.html');
  const sent2 = await js("window.mbAgentHost.webChat.send('deepseek','千问形态测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))");
  log('step: 千问形态发送 ' + JSON.stringify(sent2));
  check('千问形态：补真实回车后能发出并拿到回答',
    sent2 && sent2.ok && sent2.text.indexOf('千问形态测试') >= 0, JSON.stringify(sent2).slice(0, 240));

  // F2. Kimi 形态：发送按钮是个无 role、无文案的图标 div（send-button-container）。
  //     用 provider 自己的默认选择器（contenteditable + .markdown），只把地址指到 mock。
  //     验证点：点得到图标按钮发出去（而不是靠真实回车兜底），并且能读回回答。
  await js("(function(){const p=window.MBWebProviders.listProviders().find(x=>x.id==='kimi');" +
    "p.url=" + JSON.stringify(base + '/kimi.html') + ";return !!p;})()");
  const sentK = await jsT("window.mbAgentHost.webChat.send('kimi','Kimi形态测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 120000, 'Kimi 形态发送');
  log('step: Kimi 形态发送 ' + JSON.stringify(sentK));
  check('Kimi 形态：点图标发送按钮能发出并拿到回答',
    sentK && sentK.ok && String(sentK.text || '').indexOf('Kimi形态测试') >= 0,
    JSON.stringify(sentK).slice(0, 240));
  const sentVias = await js("(async function(){const out=[];" +
    "for(const wv of [...document.querySelectorAll('webview.agent-hidden-webview')]){" +
    "try { out.push(await wv.executeJavaScript('window.__sentVia || \"\"', true)); }" +
    "catch(e){ out.push('err'); }} return out;})()");
  log('step: 发送通道记录 ' + JSON.stringify(sentVias));
  check('Kimi 形态：走的是图标按钮点击（不是回车兜底）',
    Array.isArray(sentVias) && sentVias.indexOf('button') >= 0, JSON.stringify(sentVias));

  // H. 发送按钮和回车都不做事（输入框一直留着文字）：必须报「没发出去」并且不等满 4 分钟。
  //    注意不能因为「输入框还留着文字」就立刻判死 —— 有的网页发出去后并不清空输入框，
  //    那样会把正常对话误杀（基础用例 B 就是这种页面）。判死证据是「页面没有任何 POST」，
  //    或者「输入框留着文字 + 页面没有在生成」（Kimi 这类总有埋点请求的站点，见用例 K）。
  await point(base + '/nosend.html');
  const tH = Date.now();
  const sent3 = await jsT("window.mbAgentHost.webChat.send('deepseek','发不出去测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 150000, '没发出去');
  const costH = Date.now() - tH;
  log('step: 没发出去 ' + JSON.stringify(sent3) + ' 耗时=' + costH);
  check('消息没发出去时报错且不等满 4 分钟',
    !!(sent3 && sent3.ok === false && /没有发出任何 POST|没发出去/.test(String(sent3.error || '')) && costH < 120000),
    JSON.stringify(sent3) + ' 耗时=' + costH);

  // I. 输入框清空了但页面一条请求都没发：45 秒内必须报错，而不是干等 4 分钟。
  await point(base + '/silent.html');
  const tI = Date.now();
  const sent4 = await jsT("window.mbAgentHost.webChat.send('deepseek','静默测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 150000, '没有请求');
  const costI = Date.now() - tI;
  log('step: 没有请求 ' + JSON.stringify(sent4) + ' 耗时=' + costI);
  check('页面没有任何 POST 时提前报错',
    !!(sent4 && sent4.ok === false && /没有发出任何 POST|没发出去/.test(String(sent4.error || '')) && costI < 120000),
    JSON.stringify(sent4) + ' 耗时=' + costI);

  // J. 失败时必须留下真实页面快照（logs/web-page.log），否则下次只能靠猜。
  const snapLog = path.join(UD, 'logs', 'web-page.log');
  let snapBody = '';
  try { snapBody = fs.readFileSync(snapLog, 'utf8'); } catch (e) { snapBody = ''; }
  log('step: 快照日志 ' + snapBody.length + ' 字节');
  check('失败时落盘真实页面快照',
    snapBody.indexOf('"stage"') >= 0 && snapBody.indexOf('hookInstalled') >= 0 &&
    snapBody.indexOf('sendButtons') >= 0 && snapBody.indexOf('"inputs"') >= 0 &&
    snapBody.indexOf('allInputs') >= 0 && snapBody.indexOf('inputSelHits') >= 0,
    snapBody.slice(-240));

  // K. Kimi 真机形态的「假发送」：页面有埋点 POST（seen 不会空），但消息没提交 ——
  //    输入框留着我们的话、页面没有在生成。这种也必须提前报「没发出去」，
  //    不能因为埋点请求就把判死条件整个跳过、干等 4 分钟。
  await js("(function(){const p=window.MBWebProviders.listProviders().find(x=>x.id==='kimi');" +
    "p.url=" + JSON.stringify(base + '/kimidead.html') + ";return !!p;})()");
  const tK = Date.now();
  const sent5 = await jsT("window.mbAgentHost.webChat.send('kimi','假发送测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 150000, 'Kimi 假发送');
  const costK = Date.now() - tK;
  log('step: Kimi 假发送 ' + JSON.stringify(sent5) + ' 耗时=' + costK);
  check('Kimi 形态：埋点请求骗不过判死，没发出去照样提前报错',
    !!(sent5 && sent5.ok === false && /没发出去/.test(String(sent5.error || '')) && costK < 120000),
    JSON.stringify(sent5) + ' 耗时=' + costK);

  // L. 千问真机形态：占位符「\ufeff向千问提问」是编辑器里的真实文本节点。
  //    空编辑器必须被读成空（否则发送后永远误判「输入框里还留着文字、没发出去」）。
  await point(base + '/qwenph.html');
  // 把 deepseek 的隐藏页（上一用例停在 silent.html，kimi 的不动）导航到占位符页面。
  await jsT("(async function(){for(const wv of document.querySelectorAll('webview.agent-hidden-webview')){" +
    "try{const u=String(await wv.executeJavaScript('location.href',true));" +
    "if(u.indexOf('kimi')<0){wv.src=" + JSON.stringify(base + '/qwenph.html') + ";return 'nav:' + u;}}catch(e){}}" +
    "return 'not-found';})()", 15000, '导航到占位符页');
  const readInputValue = "(async function(){const code=window.MBWebProviders.buildInputValueScript('deepseek');" +
    "for(let i=0;i<15;i++){for(const wv of document.querySelectorAll('webview.agent-hidden-webview')){" +
    "try{const u=String(await wv.executeJavaScript('location.href',true));" +
    "if(u.indexOf('qwenph')>=0){const v=await wv.executeJavaScript(code,true);if(v&&v.ok)return v;}}catch(e){}}" +
    "await new Promise(function(r){setTimeout(r,300);});}" +
    "return {ok:false,error:'没有找到指向 qwenph 的隐藏页'};})()";
  const phProbe = await jsT(readInputValue, 20000, '占位符读值');
  log('step: 占位符读值 ' + JSON.stringify(phProbe));
  check('千问占位符形态：空编辑器（只有占位符文本节点）读成空',
    !!(phProbe && phProbe.ok === true && String(phProbe.value || '') === ''), JSON.stringify(phProbe));
  const sentPH = await jsT("window.mbAgentHost.webChat.send('deepseek','占位符形态测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 120000, '占位符形态发送');
  log('step: 占位符形态发送 ' + JSON.stringify(sentPH));
  check('千问占位符形态：发送后输入框被读成空（不再误判没发出去）',
    sentPH && sentPH.ok && String(sentPH.text || '').indexOf('占位符形态测试') >= 0,
    JSON.stringify(sentPH).slice(0, 240));
  const phProbe2 = await jsT(readInputValue, 20000, '发送后读值');
  check('千问占位符形态：发送完成后再读仍是空（占位符不算内容）',
    !!(phProbe2 && phProbe2.ok === true && String(phProbe2.value || '') === ''), JSON.stringify(phProbe2));

  // M. hook 证据链（千问真机踩过的两个坑）：
  //    1) query 带 chat_client=h5 的会员/语音接口不能被当成聊天接口污染 raw；
  //    2) 每个 POST 的下落（状态码 / 无响应）必须记进 net，超时报错才有据可依。
  const hookSrc = await js("window.MBWebProviders.buildHookSource()");
  const hangWv = await jsT("(function(){var wv=document.createElement('webview');" +
    "wv.className='webview agent-diag-webview';" +
    "wv.style.cssText='position:absolute;left:0;top:0;width:900px;height:700px;';" +
    "document.body.appendChild(wv);window.__diagWv=wv;" +
    "wv.src=" + JSON.stringify(base + '/hangposts.html') + ";return 'created';})()", 10000, '建下落测试页');
  await wait(1800);
  const hangReady = await jsT("(async function(){var wv=window.__diagWv;if(!wv)return 'no-wv';" +
    "for(var i=0;i<40;i++){try{var h=await wv.executeJavaScript('document.readyState',true);" +
    "if(h==='complete')return 'ready';}catch(e){}await new Promise(function(r){setTimeout(r,250);});}return 'not-ready';})()",
    20000, '下落页就绪');
  const instHook = await jsT("window.__diagWv.executeJavaScript(" + JSON.stringify(hookSrc) + ", true).then(function(){return 'ok';}, function(e){return 'err:' + e;})", 8000, '注入hook');
  log('step: 下落页 ' + JSON.stringify(hangReady) + ' hook=' + instHook);
  await jsT("window.__diagWv.executeJavaScript('document.getElementById(\"go\").click(), 1', true)", 8000, '点go');
  await wait(2200);
  const netDump = await jsT("window.__diagWv.executeJavaScript('(function(){var s=window.__mbWebChat||{};return {net:(s.net||[]),raw:String(s.raw||\"\")};})()', true)", 8000, '读POST下落');
  log('step: POST 下落 ' + JSON.stringify(netDump).slice(0, 600));
  const netArr = netDump && Array.isArray(netDump.net) ? netDump.net : [];
  const recOf = (frag) => netArr.find((r) => String(r.url || '').indexOf(frag) >= 0) || null;
  const member = recOf('/api/member/');
  const chatRec = recOf('/api/v2/chat');
  const voice = recOf('/voice/');
  check('POST 下落：正常返回的请求记录到状态码',
    !!(member && member.status === 200), JSON.stringify(member));
  check('POST 下落：一直没有响应的请求记成「无响应（status=null）」',
    !!(voice && voice.status === null && !voice.err), JSON.stringify(voice));
  check('POST 下落：真正的聊天接口被识别并抓到回复',
    !!(chatRec && chatRec.status === 200 && netDump && String(netDump.raw || '').indexOf('你好') >= 0),
    JSON.stringify({ chatRec, raw: String((netDump && netDump.raw) || '').slice(0, 80) }));
  check('查询串不再把会员接口当成聊天接口（raw 不被覆盖）',
    !!(netDump && String(netDump.raw || '').indexOf('voice_name') < 0 && String(netDump.raw || '').indexOf('你好') >= 0),
    String((netDump && netDump.raw) || '').slice(0, 160));

  // N. 接口被网关挂起（千问真机的核心故障形态）：聊天请求发出后连响应头都拿不到。
  //    不能干等 4 分钟：约 45 秒判「接口挂起」，自动刷新隐藏页重发一次；
  //    重发仍被挂起才报错，错误里必须带「发出后无响应」的 POST 下落和重发说明。
  await point(base + '/hangchat.html');
  const tN = Date.now();
  const sentHang = await jsT("window.mbAgentHost.webChat.send('deepseek','挂起测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 220000, '接口挂起');
  const costN = Date.now() - tN;
  log('step: 接口挂起 ' + JSON.stringify(sentHang).slice(0, 400) + ' 耗时=' + costN);
  check('接口挂起：约 45 秒识别，自动重发一次后报错（总耗时远小于两个 4 分钟）',
    !!(sentHang && sentHang.ok === false && costN > 70000 && costN < 200000),
    JSON.stringify(sentHang).slice(0, 240) + ' 耗时=' + costN);
  check('接口挂起：报错带上「发出后无响应」的 POST 下落',
    !!(sentHang && sentHang.ok === false && /发出后无响应/.test(String(sentHang.error || ''))),
    JSON.stringify(sentHang).slice(0, 300));
  check('接口挂起：报错说明已自动刷新隐藏页重发过一次',
    !!(sentHang && sentHang.ok === false && /重发过一次/.test(String(sentHang.error || ''))),
    JSON.stringify(sentHang).slice(0, 300));
  let hangLog = '';
  try { hangLog = fs.readFileSync(snapLog, 'utf8'); } catch (e) { hangLog = ''; }
  check('接口挂起：落盘 stage=hang 快照（含 net 下落）',
    hangLog.indexOf('"stage": "hang"') >= 0 && hangLog.indexOf('"net"') >= 0,
    hangLog.slice(-200));

  // O. 首页「固执编辑器」：第一次输入（真实粘贴）只进 DOM，框架不认、发送按钮禁着。
  //    粘贴后的 ready 检测要用 execCommand 重填一次把它点亮；就算这步错过，
  //    发送轮询里 8 秒后的自救也会补上。无论如何不能拖到 45 秒判死。
  await point(base + '/stubborn.html');
  const tO = Date.now();
  const sentStub = await jsT("window.mbAgentHost.webChat.send('deepseek','固执首页测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 120000, '固执首页');
  const costO = Date.now() - tO;
  log('step: 固执首页 ' + JSON.stringify(sentStub).slice(0, 400) + ' 耗时=' + costO);
  check('固执首页：粘贴没被框架认下时能自动重填并发出（远早于 45 秒判死）',
    !!(sentStub && sentStub.ok === true && /你好|固执首页/.test(String(sentStub.text || '')) && costO < 40000),
    JSON.stringify(sentStub).slice(0, 240) + ' 耗时=' + costO);

  // P. 水合陷阱首页（12-17 真机故障的精确复刻）：粘贴被框架丢掉、execCommand 只有
  //    input 没有 beforeinput 也不认，只有 insertText（输入法通道）能点亮发送按钮。
  //    验证 fill 阶梯会自动升级到 type 通道，把这条真机死路走通。
  await point(base + '/hydrate.html');
  const tP = Date.now();
  const sentHyd = await jsT("window.mbAgentHost.webChat.send('deepseek','水合陷阱测试',{})" +
    ".then(t=>({ok:true,text:String(t||'')}), e=>({ok:false,error:String(e&&e.message||e)}))", 120000, '水合陷阱首页');
  const costP = Date.now() - tP;
  log('step: 水合陷阱首页 ' + JSON.stringify(sentHyd).slice(0, 400) + ' 耗时=' + costP);
  check('水合陷阱首页：粘贴与 execCommand 都被丢掉时 insertText 通道能救回',
    !!(sentHyd && sentHyd.ok === true && /你好|水合首页/.test(String(sentHyd.text || '')) && costP < 40000),
    JSON.stringify(sentHyd).slice(0, 240) + ' 耗时=' + costP);

  try { server.close(); } catch (_) { /* ignore */ }
  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
