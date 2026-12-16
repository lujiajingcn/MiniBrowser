'use strict';
/**
 * 回归诊断：网页端登录模式下的「工具调用循环」——
 * 让网页端登录也能做 API Key 模式那套操作（读当前页 / 搜索 / 开标签 / 存收藏）。
 *
 * 用本地 HTTP 服务伪造一个网页版聊天页：
 *   第一轮收到问题 → 回复一个 minibrowser_tool 工具调用块（走 SSE 网络流，顺带验证 hook）
 *   第二轮收到工具结果回填 → 回复最终答案
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-web-tools.js
 */
const { app, BrowserWindow } = require('electron');
const APP = 'E:\\study_lujiajing\\WorkSpace_MiniBrowser\\MiniBrowser';
const { setupAgent } = require(APP + '\\agent-core');
setupAgent();
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const UD = path.join(os.tmpdir(), 'mb-diag-agentwebtools-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-web-tools.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-web-tools.log');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try { fs.appendFileSync(LOG, msg + '\\n', 'utf8'); } catch (_) { /* ignore */ }
}
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  log('finish ' + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}
log('script loaded ' + new Date().toISOString());
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 180000);

// 伪造的聊天页：工具块用 String.fromCharCode 拼反引号，避免脚本里出现反引号字面量
const CHAT_PAGE = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Mock Tool Chat</title></head>',
  '<body>',
  '  <div id="log"></div>',
  '  <div class="composer">',
  '    <textarea placeholder="给 DeepSeek 发消息" style="width:600px;height:60px"></textarea>',
  '    <button aria-label="发送" onclick="send()">发送</button>',
  '  </div>',
  '  <script>',
  '    var BT = String.fromCharCode(96, 96, 96);',
  '    var NL = String.fromCharCode(10);',
  '    function send() {',
  '      var ta = document.querySelector("textarea");',
  '      var q = ta.value;',
  '      ta.value = "";',
  '      var answer;',
  '      if (q.indexOf("工具：read_current_page") >= 0) {',
  '        answer = "最终回答：我已经读到当前页了。";',
  '      } else {',
  '        answer = BT + "minibrowser_tool" + NL +',
  '          JSON.stringify({ name: "read_current_page", arguments: {} }) + NL + BT;',
  '      }',
  '      var sse = "data: " + JSON.stringify({ choices: [{ delta: { content: answer } }] }) +',
  '        String.fromCharCode(10, 10) + "data: [DONE]" + String.fromCharCode(10, 10);',
  '      fetch("/api/v0/chat/completion", { method: "POST", body: sse }).catch(function () {});',
  '      var box = document.createElement("div");',
  '      box.className = "ds-markdown";',
  '      box.textContent = answer;',
  '      document.getElementById("log").appendChild(box);',
  '    }',
  '  </script>',
  '</body></html>'
].join('\n');

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c.toString('utf8'); });
        req.on('end', () => {
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.end(raw);
        });
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(CHAT_PAGE);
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
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) log('renderer console: ' + message);
  });
  await win.webContents.loadFile(APP + '\\index.html');
  await wait(2500);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 300) });
    if (!ok) out.fails.push(name);
  };

  await js("(function(){"
    + "const list = window.MBWebProviders.listProviders();"
    + "const p = list.find(x=>x.id==='deepseek');"
    + "p.url = " + JSON.stringify(base + '/chat.html') + ";"
    + "p.guest.inputSelectors = ['textarea'];"
    + "p.guest.answerSelectors = ['.ds-markdown'];"
    + "p.guest.domain = '127.0.0.1';"
    + "return true;})()");

  await js("(function(){const s=document.querySelector('#sidebar-body .ag-mode-select');"
    + "s.value='web'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(700);

  await js("(function(){const t=document.querySelector('#sidebar-body textarea.ag-input[placeholder^=提问]');"
    + "const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;"
    + "setter.call(t,'请读一下当前页面');"
    + "t.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
  await wait(200);
  await js("(function(){const b=document.querySelector('#sidebar-body .ag-send-btn'); if(b) b.click(); return true;})()");

  let answer = '';
  let notes = '';
  for (let i = 0; i < 50; i++) {
    await wait(800);
    const snap = await js("(function(){"
      + "const msgs=[...document.querySelectorAll('#sidebar-body .ag-msg.assistant .ag-msg-body')];"
      + "const last=msgs.length?msgs[msgs.length-1]:null;"
      + "const notes=[...document.querySelectorAll('#sidebar-body .ag-note')].map(n=>n.textContent).join(' | ');"
      + "return { answer: last ? last.textContent : '', notes: notes };})()");
    answer = snap.answer || '';
    notes = snap.notes || '';
    if (answer.indexOf('最终回答') >= 0) break;
  }
  log('step: answer=' + JSON.stringify(answer) + ' notes=' + JSON.stringify(notes));

  check('网页端模型发起工具调用后，最终答案回到面板', answer.indexOf('最终回答') >= 0, JSON.stringify(answer));
  check('面板出现工具执行记录', notes.indexOf('read_current_page') >= 0, JSON.stringify(notes));

  // 回答渲染完才落盘；DOM 通道要等够长的静默期才收尾，落盘发生在收尾之后，
  // 这里轮询等会话文件出现（而不是固定等几秒）。
  const sessDir = path.join(UD, 'AgentSessions');
  let sessFiles = [];
  let sessBody = '';
  for (let i = 0; i < 60; i++) {
    sessFiles = fs.existsSync(sessDir) ? fs.readdirSync(sessDir).filter((f) => f.endsWith('.json')) : [];
    sessBody = '';
    for (const f of sessFiles) {
      try {
        const b = fs.readFileSync(path.join(sessDir, f), 'utf8');
        if (b.indexOf('最终回答') >= 0) { sessBody = b; break; }
        if (!sessBody) sessBody = b;
      } catch (e) { /* 忽略 */ }
    }
    if (sessFiles.length && sessBody.indexOf('最终回答') >= 0) break;
    await wait(1000);
  }
  log('step: 落盘等待结束 files=' + JSON.stringify(sessFiles));
  // 留一张侧边栏截图：工具记录 + 最终回答
  try {
    const rect = await js("(function(){const s=document.querySelector('#sidebar-body').getBoundingClientRect();" +
      "return {x:Math.max(0,Math.floor(s.left)-4), y:Math.max(0,Math.floor(s.top)-4)," +
      "width:Math.ceil(s.width)+8, height:Math.ceil(s.height)+8};})()");
    const shot = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(os.tmpdir(), 'mb-shot-web-tools.png'), shot.toPNG());
  } catch (e) { log('截图失败: ' + ((e && e.message) || e)); }

  check('网页端对话落盘到历史对话', sessFiles.length > 0, JSON.stringify(sessFiles));
  check('落盘内容含最终回答', sessBody.indexOf('最终回答') >= 0, sessBody.slice(0, 200));

  try { server.close(); } catch (_) { /* 忽略 */ }
  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
