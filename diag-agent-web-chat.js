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
ipcMain.handle('mb-webview-paste', async (_e, webContentsId, text) => {
  const wc = webContents.fromId(Number(webContentsId) || 0);
  if (!wc || wc.isDestroyed()) return { ok: false, error: '目标页面不可用' };
  try {
    clipboard.writeText(String(text == null ? '' : text));
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control' });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    return { ok: true };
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
// H / I 两题要等「页面没有任何 POST」的提前报错（各约 50 秒），看门狗放宽到 5 分钟。
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 300000);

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

let statefulLoggedIn = false;
const STATEFUL_LOGGED_OUT = `<!doctype html><html><head><meta charset="utf-8"><title>Mock 千问（未登录）</title></head>
<body>
  <div class="composer">
    <div contenteditable="true" data-placeholder="向千问提问" style="width:600px;height:40px"></div>
  </div>
  <button title="登录">登录</button>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url.indexOf('login') >= 0) res.end(LOGIN_PAGE);
      else if (req.url.indexOf('stateful') >= 0) res.end(statefulLoggedIn ? CHAT_PAGE : STATEFUL_LOGGED_OUT);
      else if (req.url.indexOf('qwen') >= 0) res.end(QWEN_PAGE);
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
  //    那样会把正常对话误杀（基础用例 B 就是这种页面），所以判死只依据「页面有没有发出请求」。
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

  try { server.close(); } catch (_) { /* ignore */ }
  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
